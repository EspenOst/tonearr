// Background job: sends approved requests to Lidarr and updates status from Lidarr + Emby.
import { config } from './config.js';
import * as db from './db.js';
import * as lidarr from './lidarr.js';
import * as emby from './emby.js';
import { VARIOUS_ARTISTS } from './musicbrainz.js';
import { isSetupRequired, isLidarrConfigured } from './settings.js';

const TO_PROCESS = new Set(['approved', 'waiting']);
const TRACKED = new Set(['searching', 'downloading', 'downloaded']);
const ACTIVE = new Set([...TO_PROCESS, ...TRACKED]);
const MAX_ATTEMPTS = 30; // ~15 min at a 30 sec interval

export function computeStatus(req) {
  if (req.status === 'pending' || req.status === 'declined') return req.status;
  const s = req.items.map((i) => i.status);
  if (s.length && s.every((x) => x === 'available')) return 'available';
  const active = s.some((x) => ACTIVE.has(x));
  if (s.some((x) => x === 'available')) return 'partial';
  if (!active && s.some((x) => x === 'failed')) return 'failed';
  if (s.some((x) => x === 'downloading')) return 'downloading';
  if (s.some((x) => x === 'downloaded')) return 'downloaded';
  return 'processing';
}

/** Sends the outstanding albums in a request to Lidarr. */
export async function processRequest(req) {
  const todo = req.items.filter((i) => TO_PROCESS.has(i.status));
  if (!todo.length) return;

  let artist = null;
  if (req.lidarrArtistId) artist = await lidarr.getArtist(req.lidarrArtistId).catch(() => null);
  if (!artist) artist = await lidarr.getArtistByMbid(req.artistMbid);

  const soundtracks = req.artistMbid === VARIOUS_ARTISTS; // only soundtracks can be requested from Various Artists
  if (!artist) {
    artist = await lidarr.addArtist(req.artistMbid, { monitorNew: req.monitorNew, soundtracks, albumMbids: todo.map((i) => i.mbid) });
    for (const i of todo) i.status = 'waiting';
    db.updateRequest(req, { lidarrArtistId: artist.id, artistAddedByUs: true, error: '' });
    db.updateRequest(req, { status: computeStatus(req) });
    console.log(`[worker] #${req.id}: added ${req.artistName} to Lidarr (id ${artist.id}), waiting for album list`);
    return; // Lidarr fetches the album list asynchronously – we continue next round
  }

  if (req.lidarrArtistId !== artist.id) req.lidarrArtistId = artist.id;
  // Right after an artist is added, Lidarr unmonitors every album it wasn't asked for once it has scanned
  // the artist – also albums monitored in the meantime, e.g. by another request. Wait until it is done.
  if (lidarr.isArtistBeingAdded(artist) && todo.some((i) => (i.attempts || 0) < MAX_ATTEMPTS / 2)) {
    for (const i of todo) {
      i.status = 'waiting';
      i.attempts = (i.attempts || 0) + 1;
    }
    db.updateRequest(req, { status: computeStatus(req) });
    return;
  }
  // An artist already in Lidarr may be unmonitored – then Lidarr would never look for the albums again
  artist = await lidarr.setArtistMonitoring(artist, { monitorNew: req.monitorNew ? true : undefined, soundtracks });

  const albums = await lidarr.getAlbums(artist.id);
  const ready = [];
  let refreshing = null; // only asked when an album is missing
  for (const item of todo) {
    const album = albums.find((a) => a.foreignAlbumId === item.mbid);
    if (album) {
      item.lidarrAlbumId = album.id;
      item.status = 'searching';
      item.error = '';
      ready.push(album.id);
      continue;
    }
    item.status = 'waiting';
    item.attempts = (item.attempts || 0) + 1;
    // Not in the artist's album list: the metadata profile leaves out this type (EP/Single/Live etc.),
    // or Lidarr hasn't picked up a new release yet. Add the album on its own – but not while Lidarr is
    // still fetching the artist's albums, or the two could add the same album twice.
    if (!item.addSent) {
      if (refreshing === null) refreshing = await lidarr.isArtistRefreshing(artist.id).catch(() => true);
      if (!refreshing) {
        item.addSent = true;
        try {
          const added = await lidarr.addAlbum(item.mbid, artist);
          item.lidarrAlbumId = added.id;
          item.status = 'searching'; // Lidarr searches by itself once it has the track list
          item.error = '';
          console.log(`[worker] #${req.id}: added "${item.title}" to ${req.artistName} in Lidarr`);
          continue;
        } catch (e) {
          item.error = e.message;
          console.error(`[worker] #${req.id}: could not add "${item.title}" to Lidarr:`, e.message);
        }
      }
    }
    if (item.attempts >= MAX_ATTEMPTS) {
      item.status = 'failed';
      item.error = item.error || 'The album never showed up in Lidarr.';
    }
  }
  if (ready.length) {
    await lidarr.monitorAlbums(ready);
    await lidarr.searchAlbums(ready);
    console.log(`[worker] #${req.id}: monitoring and searching for ${ready.length} album(s) for ${req.artistName}`);
  }
  db.updateRequest(req, { status: computeStatus(req), error: '' });
}

/** Updates the status of all active requests based on the Emby library and Lidarr. */
export async function syncStatuses() {
  const reqs = db.listRequests().filter((r) => r.status !== 'declined' && r.items.some((i) => i.status !== 'available' && i.status !== 'declined'));
  if (!reqs.length) return;

  const idx = await emby.getIndex().catch(() => null);
  const needsLidarr = isLidarrConfigured() && reqs.some((r) => r.items.some((i) => TRACKED.has(i.status)));
  const queue = needsLidarr ? await lidarr.getQueue().catch(() => []) : [];
  const queueByAlbum = new Map();
  for (const q of queue) {
    const prev = queueByAlbum.get(q.albumId);
    queueByAlbum.set(q.albumId, prev ? { size: prev.size + (q.size || 0), sizeleft: prev.sizeleft + (q.sizeleft || 0) } : { size: q.size || 0, sizeleft: q.sizeleft || 0 });
  }
  const albumsByArtist = new Map();
  const artistsById = new Map();
  const remonitor = [];

  for (const req of reqs) {
    let changed = false;
    for (const item of req.items) {
      if (item.status === 'available' || item.status === 'declined') continue;
      const before = JSON.stringify([item.status, item.progress]);

      // Once Lidarr has the files, an album with the same name in Emby counts too – Emby's IDs can be wrong
      const inEmby = emby.findAlbum(idx, { rgMbid: item.mbid, releaseIds: item.releaseIds || [], artistName: req.artistName, title: item.title })
        || (item.status === 'downloaded' && emby.findAlbumByName(idx, req.artistName, item.title));
      if (inEmby) {
        item.status = 'available';
        item.embyId = inEmby.embyId;
        item.progress = null;
        item.error = '';
      } else if (needsLidarr && TRACKED.has(item.status) && req.lidarrArtistId && item.lidarrAlbumId) {
        if (!albumsByArtist.has(req.lidarrArtistId)) {
          albumsByArtist.set(req.lidarrArtistId, await lidarr.getAlbums(req.lidarrArtistId).catch(() => null));
        }
        const album = albumsByArtist.get(req.lidarrArtistId)?.find((a) => a.id === item.lidarrAlbumId);
        if (album) {
          item.releaseIds = (album.releases || []).map((r) => r.foreignReleaseId).filter(Boolean);
          const q = queueByAlbum.get(album.id);
          const st = album.statistics || {};
          if (q) {
            item.status = 'downloading';
            item.progress = q.size ? Math.max(0, Math.min(100, Math.round(100 * (1 - q.sizeleft / q.size)))) : null;
          } else if (st.trackFileCount > 0) {
            item.status = 'downloaded';
            item.progress = Math.round(st.percentOfTracks ?? 100);
          } else {
            item.status = 'searching';
            item.progress = null;
            // Unmonitored in Lidarr, e.g. by its post-add step before v0.3.15 – Lidarr would never grab it.
            // Fixed once only, so an album someone unmonitors in Lidarr on purpose stays that way.
            if (!album.monitored && !item.remonitored) {
              item.remonitored = true;
              remonitor.push(album.id);
              changed = true;
            }
          }
        }
      }
      if (JSON.stringify([item.status, item.progress]) !== before) changed = true;
    }
    // Lidarr only looks for monitored albums of monitored artists. Adding an artist with "Monitor: None"
    // unmonitors the artist too, and before v0.3.15 Lidarr could undo Tonearr monitoring it again.
    // Fixed once per request, like the albums above.
    const searching = req.items.filter((i) => i.status === 'searching' && i.lidarrAlbumId);
    if (needsLidarr && searching.length && req.lidarrArtistId && !req.artistRemonitored) {
      if (!artistsById.has(req.lidarrArtistId)) artistsById.set(req.lidarrArtistId, await lidarr.getArtist(req.lidarrArtistId).catch(() => null));
      const artist = artistsById.get(req.lidarrArtistId);
      if (artist && !artist.monitored && !lidarr.isArtistBeingAdded(artist)) {
        artistsById.set(artist.id, await lidarr.setArtistMonitoring(artist));
        req.artistRemonitored = true;
        changed = true;
        remonitor.push(...searching.map((i) => i.lidarrAlbumId));
        console.log(`[worker] #${req.id}: ${req.artistName} was not monitored in Lidarr – monitored it again`);
      }
    }
    const status = computeStatus(req);
    if (changed || status !== req.status) db.updateRequest(req, { status });
  }
  if (remonitor.length) {
    const ids = [...new Set(remonitor)];
    await lidarr.monitorAlbums(ids);
    await lidarr.searchAlbums(ids);
    console.log(`[worker] monitoring and searching again for ${ids.length} album(s) Lidarr had unmonitored`);
  }
}

let running = false;
export async function runOnce() {
  if (running || isSetupRequired()) return;
  running = true;
  try {
    for (const req of isLidarrConfigured() ? db.listRequests().reverse() : []) {
      if (req.status === 'pending' || req.status === 'declined') continue;
      if (!req.items.some((i) => TO_PROCESS.has(i.status))) continue;
      try {
        await processRequest(req);
      } catch (e) {
        console.error(`[worker] #${req.id} failed:`, e.message);
        db.updateRequest(req, { error: e.message });
      }
    }
    await syncStatuses();
  } catch (e) {
    console.error('[worker] sync failed:', e.message);
  } finally {
    running = false;
  }
}

export function startWorker() {
  setTimeout(runOnce, 3000);
  setInterval(runOnce, config.workerIntervalSec * 1000);
  setInterval(db.pruneSessions, 3600 * 1000);
}
