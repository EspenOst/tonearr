// Fake Emby and Lidarr servers for local testing.
//   node dev/mock.js   -> Emby on :18096, Lidarr on :18686, SMTP on :12525
// Users: admin/admin (administrator), alice/alice (regular user)
// Simulates: artist added -> album list fetched (from real MusicBrainz) -> search -> download -> shows up in Emby.
import http from 'node:http';

const UA = 'Tonearr-dev-mock/0.1 ( local testing )';
const users = { admin: { pw: 'admin', admin: true, id: 'u-admin' }, alice: { pw: 'alice', admin: false, id: 'u-alice' } };

// Emby library (starts with one album so "Available" can be tested)
const embyAlbums = [
  { Id: 'e1', Name: 'OK Computer', AlbumArtist: 'Radiohead', ProviderIds: { MusicBrainzReleaseGroup: 'b1392450-e666-3926-a536-22c65f834433' } },
  // Tagged with only a release ID – Tonearr looks up the release group in the background
  { Id: 'e2', Name: '72 Seasons', AlbumArtist: 'Metallica', ProviderIds: { MusicBrainzAlbum: '180078e3-41b8-49f4-a534-5867cce7435d' } },
  // A release ID MusicBrainz doesn't know – shows up as "not found"
  { Id: 'e3', Name: 'Unknown Album', AlbumArtist: 'Nobody', ProviderIds: { MusicBrainzAlbum: '00000000-0000-4000-8000-000000000000' } },
  // Downloaded by Lidarr, but Emby has the ID of another album with a similar name (a 2018 compilation)
  { Id: 'e4', Name: 'Led Zeppelin', AlbumArtist: 'Led Zeppelin', ProviderIds: { MusicBrainzAlbum: 'eca4f64f-78af-471d-86fe-24ed1b3a3e6b' } },
];
const embyArtists = [
  { Id: 'a1', Name: 'Radiohead', ProviderIds: { MusicBrainzArtist: 'a74b1b7f-71a5-4011-9441-d0b5e4122711' } },
  { Id: 'a2', Name: 'Metallica', ProviderIds: { MusicBrainzArtist: '65f4f0c5-ef9e-490c-aee3-909e7ae6b2ab' } },
  { Id: 'a3', Name: 'Led Zeppelin', ProviderIds: { MusicBrainzArtist: '678d88b2-87b0-403b-b63d-5da7465aecc3' } },
];

// What each user has played and marked as favourite (admin has played nothing)
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString();
const track = (artist, name, plays, lastPlayed) => ({
  Id: 't-' + name, Name: name, Type: 'Audio', AlbumArtist: artist.Name, ProviderIds: {},
  AlbumArtists: [{ Name: artist.Name, Id: artist.Id }], ArtistItems: [{ Name: artist.Name, Id: artist.Id }],
  UserData: { PlayCount: plays, LastPlayedDate: lastPlayed, Played: true },
});
const listening = {
  'u-alice': {
    played: [
      track(embyArtists[0], 'Paranoid Android', 42, daysAgo(2)),
      track(embyArtists[0], 'Karma Police', 30, daysAgo(10)),
      track(embyArtists[1], 'Battery', 8, daysAgo(400)),
      track(embyArtists[2], 'Black Dog', 1, daysAgo(1)), // played last, but least
    ],
    favourites: [{ ...embyArtists[1], Type: 'MusicArtist' }],
    // Films watched, for "Music from films you have watched" (the last one has no IMDb ID)
    films: [
      film('Interstellar', 2014, 'tt0816692', daysAgo(3)),
      film('Pulp Fiction', 1994, 'tt0110912', daysAgo(20)),
      film('Guardians of the Galaxy', 2014, 'tt2015381', daysAgo(60)),
      film('Home Video', 2020, null, daysAgo(5)),
    ],
  },
};
function film(name, year, imdb, lastPlayed) {
  return { Id: 'm-' + name, Name: name, Type: 'Movie', ProductionYear: year, ProviderIds: imdb ? { Imdb: imdb, Tmdb: '1' } : {}, UserData: { PlayCount: 1, LastPlayedDate: lastPlayed, Played: true } };
}

// Lidarr state
const artists = [];
const albums = [];
let nextId = 1;
// Led Zeppelin is already in Lidarr, with the debut album downloaded (see album e4 in Emby)
artists.push({ id: nextId++, foreignArtistId: '678d88b2-87b0-403b-b63d-5da7465aecc3', artistName: 'Led Zeppelin', monitored: true, monitorNewItems: 'none' });
albums.push({ id: nextId++, artistId: 1, foreignAlbumId: '0f18ec88-aa87-38a9-8a65-f03d81763560', title: 'Led Zeppelin', monitored: true, files: 10, releases: [] });

const json = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(data === undefined ? '' : JSON.stringify(data)); };
const body = async (req) => { const c = []; for await (const x of req) c.push(x); const s = Buffer.concat(c).toString(); return s ? JSON.parse(s) : {}; };

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (req.method === 'POST' && p === '/Users/AuthenticateByName') {
    const b = await body(req);
    const usr = users[b.Username?.toLowerCase()];
    if (!usr || usr.pw !== b.Pw) return json(res, 401, {});
    return json(res, 200, { AccessToken: 'tok-' + usr.id, User: { Id: usr.id, Name: b.Username, Policy: { IsAdministrator: usr.admin } } });
  }
  if (p === '/Sessions/Logout') return json(res, 204);
  if (req.headers['x-emby-token'] !== 'emby-key') return json(res, 401, {});
  if (p === '/System/Info') return json(res, 200, { ServerName: 'Mock Emby', Version: '4.9.0' });
  const userItems = p.match(/^\/Users\/([^/]+)\/Items$/);
  if (userItems) {
    const l = listening[decodeURIComponent(userItems[1])] || { played: [], favourites: [] };
    const filters = u.searchParams.get('Filters') || '';
    const movies = u.searchParams.get('IncludeItemTypes') === 'Movie';
    let items = filters.includes('IsFavorite') ? (movies ? [] : l.favourites) : filters.includes('IsPlayed') ? (movies ? l.films || [] : l.played) : [];
    if (u.searchParams.get('SortBy') === 'DatePlayed') {
      items = [...items].sort((a, b) => b.UserData.LastPlayedDate.localeCompare(a.UserData.LastPlayedDate));
    }
    // MOCK_MARKED_ONLY=1: like a client that only marks tracks as played – Emby sorts them by when
    // that happened, but has no play count or date to show
    if (process.env.MOCK_MARKED_ONLY) items = items.map((i) => ({ ...i, UserData: { ...i.UserData, PlayCount: 0, LastPlayedDate: undefined } }));
    // Like Emby: play counts and dates only when asked for
    if (u.searchParams.get('EnableUserData') !== 'true') items = items.map(({ UserData, ...i }) => i);
    return json(res, 200, { Items: items, TotalRecordCount: items.length });
  }
  if (p === '/Items') {
    const t = u.searchParams.get('IncludeItemTypes');
    { const items = t === 'MusicAlbum' ? embyAlbums : embyArtists; return json(res, 200, { Items: items, TotalRecordCount: items.length }); }
  }
  json(res, 404, {});
}).listen(18096, () => console.log('Mock Emby  : http://localhost:18096  (API key: emby-key)'));

// MusicBrainz answers 503 when Tonearr's own lookups from the same machine use up the rate limit – wait and try again
async function mbFetch(path) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch('https://musicbrainz.org/ws/2/' + path, { headers: { 'User-Agent': UA } }).catch(() => null);
    if (attempt < 4 && (!r || r.status === 503 || r.status === 429)) { await new Promise((ok) => setTimeout(ok, 1500 * (attempt + 1))); continue; }
    return r || { ok: false, json: async () => ({}) };
  }
}

async function fetchMbAlbums(mbid) {
  // Lidarr's metadata server lists no albums for Various Artists – soundtracks there are added one by one
  if (mbid === '89ad4ac3-39f7-470e-963a-56509c546377') return [];
  const r = await mbFetch(`release-group?artist=${mbid}&type=album&limit=100&fmt=json`);
  const d = await r.json();
  // Simulates a metadata profile that only includes studio albums – EPs and singles are added one by one
  return (d['release-groups'] || []).filter((g) => !(g['secondary-types'] || []).length);
}

// "Finds" a release after 5 sec, downloads for 20 sec, imports, and Emby sees it 10 sec later
function simulateSearch(a) {
  if (a.searching) return;
  a.searching = true;
  setTimeout(() => {
    // Nothing found right away for an album that is no longer monitored – and Lidarr never looks again
    if (!a.monitored || !artists.find((x) => x.id === a.artistId)?.monitored) { a.searching = false; return console.log(`[lidarr] ${a.title} or its artist is not monitored – not grabbed`); }
    a.dlStart = Date.now();
    setTimeout(() => finishDownload(a), 20000);
  }, 5000);
}

function finishDownload(a) {
  a.dlStart = null;
  a.files = 10;
  const artist = artists.find((x) => x.id === a.artistId);
  setTimeout(() => {
    embyAlbums.push({ Id: 'e' + a.id, Name: a.title, AlbumArtist: artist.artistName, ProviderIds: { MusicBrainzReleaseGroup: a.foreignAlbumId } });
    console.log(`[emby] ${a.title} added to the library`);
  }, 10000);
}

function stats(a) {
  return { trackFileCount: a.files, trackCount: 10, totalTrackCount: 10, percentOfTracks: a.files * 10 };
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname.replace('/api/v1', '');
  if (req.headers['x-api-key'] !== 'lidarr-key') return json(res, 401, {});
  const m = req.method;
  try {
    if (p === '/system/status') return json(res, 200, { version: '2.9.0-mock' });
    if (p === '/rootfolder') return json(res, 200, [{ id: 1, path: '/music' }]);
    if (p === '/qualityprofile') return json(res, 200, [{ id: 1, name: 'Lossless' }, { id: 2, name: 'Standard' }]);
    if (p === '/metadataprofile') return json(res, 200, [{ id: 1, name: 'Standard' }, { id: 2, name: 'Soundtracks' }]);
    if (p === '/artist/lookup') {
      const mbid = u.searchParams.get('term').replace('lidarr:', '');
      const r = await mbFetch(`artist/${mbid}?fmt=json`);
      const a = await r.json();
      // Real pictures from Lidarr's metadata server, like Lidarr itself
      const meta = await fetch(`https://api.lidarr.audio/api/v0.4/artist/${mbid}`).then((x) => x.json()).catch(() => ({}));
      const images = (meta.images || []).map((i) => ({ coverType: i.CoverType.toLowerCase(), remoteUrl: i.remoteUrl }));
      return json(res, 200, [{ foreignArtistId: mbid, artistName: a.name || meta.artistname, overview: `${a.name || meta.artistname} is an artist (mock description from Lidarr).`, images }]);
    }
    if (p === '/artist' && m === 'GET') return json(res, 200, artists.filter((a) => !u.searchParams.get('mbId') || a.foreignArtistId === u.searchParams.get('mbId')));
    if (p === '/artist' && m === 'POST') {
      const b = await body(req);
      if (artists.some((a) => a.foreignArtistId === b.foreignArtistId)) return json(res, 400, [{ errorMessage: 'This artist has already been added' }]);
      // Like Lidarr's AddArtistService: "Monitor: None" unmonitors the artist itself as well
      const a = { ...b, id: nextId++, refreshing: true, monitored: b.addOptions?.monitor === 'none' ? false : !!b.monitored };
      artists.push(a);
      console.log(`[lidarr] added artist ${a.artistName}`);
      // The album list arrives after a while (like a real "RefreshArtist")
      setTimeout(async () => {
        for (const g of await fetchMbAlbums(a.foreignArtistId)) {
          albums.push({ id: nextId++, artistId: a.id, foreignAlbumId: g.id, title: g.title, monitored: false, files: 0, releases: [] });
        }
        a.refreshing = false;
        console.log(`[lidarr] fetched ${albums.filter((x) => x.artistId === a.id).length} albums for ${a.artistName}`);
        // Then the folder scan, after which Lidarr applies addOptions to every album of the artist – also
        // ones monitored in the meantime – and clears them (ArtistScannedHandler)
        setTimeout(() => {
          const o = a.addOptions || {};
          const keep = o.albumsToMonitor || [];
          for (const x of albums.filter((y) => y.artistId === a.id)) {
            if (keep.length) x.monitored = keep.includes(x.foreignAlbumId);
            else if (o.monitor === 'none') x.monitored = false;
          }
          a.addOptions = null;
          console.log(`[lidarr] post-add for ${a.artistName}: monitored ${albums.filter((y) => y.artistId === a.id && y.monitored).length} album(s)`);
        }, 4000);
      }, 4000);
      return json(res, 201, a);
    }
    let mm;
    if ((mm = p.match(/^\/artist\/(\d+)$/))) {
      const a = artists.find((x) => x.id === Number(mm[1]));
      if (!a) return json(res, 404, {});
      if (m === 'PUT') Object.assign(a, await body(req));
      return json(res, 200, a);
    }
    if (p === '/album' && m === 'GET') {
      // Without artistId: every album in Lidarr, like the real API
      const id = Number(u.searchParams.get('artistId'));
      return json(res, 200, albums.filter((a) => !id || a.artistId === id).map((a) => ({ ...a, statistics: stats(a) })));
    }
    if (p === '/album/lookup') {
      const mbid = u.searchParams.get('term').replace('lidarr:', '');
      const r = await mbFetch(`release-group/${mbid}?fmt=json`);
      if (!r.ok) return json(res, 200, []);
      const g = await r.json();
      return json(res, 200, [{ foreignAlbumId: g.id, title: g.title, albumType: g['primary-type'], artist: {} }]);
    }
    if (p === '/album' && m === 'POST') {
      // A single album added by hand – kept regardless of the metadata profile, searched for after the track list
      const b = await body(req);
      if (!b.artist?.id || !b.artist.qualityProfileId || !b.artist.metadataProfileId) return json(res, 400, [{ errorMessage: 'mock: artist with profiles is required' }]);
      if (albums.some((x) => x.foreignAlbumId === b.foreignAlbumId)) return json(res, 400, [{ errorMessage: 'This album has already been added.' }]);
      const a = { id: nextId++, artistId: b.artist.id, foreignAlbumId: b.foreignAlbumId, title: b.title, monitored: !!b.monitored, files: 0, releases: [] };
      albums.push(a);
      console.log(`[lidarr] added album ${a.title} (${b.albumType})`);
      if (b.addOptions?.searchForNewAlbum) setTimeout(() => simulateSearch(a), 2000);
      return json(res, 201, a);
    }
    if (p === '/album/monitor' && m === 'PUT') {
      const b = await body(req);
      albums.filter((a) => b.albumIds.includes(a.id)).forEach((a) => (a.monitored = b.monitored));
      return json(res, 202, {});
    }
    if (p === '/command' && m === 'POST') {
      const b = await body(req);
      console.log(`[lidarr] command ${b.name}`, b.albumIds || b.artistId || '');
      if (b.name === 'AlbumSearch') for (const id of b.albumIds) simulateSearch(albums.find((x) => x.id === id));
      return json(res, 201, { id: nextId++, name: b.name });
    }
    if (p === '/command' && m === 'GET') {
      return json(res, 200, artists.filter((a) => a.refreshing).map((a) => ({ id: nextId++, name: 'RefreshArtist', status: 'started', body: { artistIds: [a.id], isNewArtist: true } })));
    }
    if (p === '/queue') {
      const records = albums.filter((a) => a.dlStart).map((a) => {
        const done = Math.min(1, (Date.now() - a.dlStart) / 20000);
        return { albumId: a.id, artistId: a.artistId, title: a.title, size: 100e6, sizeleft: 100e6 * (1 - done), status: 'downloading' };
      });
      return json(res, 200, { records, totalRecords: records.length });
    }
    json(res, 404, { message: 'mock: unknown ' + p });
  } catch (e) {
    json(res, 500, { message: e.message });
  }
}).listen(18686, () => console.log('Mock Lidarr: http://localhost:18686  (API key: lidarr-key)'));

// ---------- Fake mail server (SMTP, no encryption) ----------
// Settings → Email notifications: server localhost, port 12525, encryption "None", any username/password.
// Received emails are printed here.
import net from 'node:net';
net.createServer((sock) => {
  let data = null;
  let authStep = 0;
  const say = (l) => sock.write(l + '\r\n');
  say('220 mock-smtp ready');
  let buf = '';
  sock.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (data !== null) {
        if (line !== '.') { data.push(line); continue; }
        const raw = data.join('\n');
        data = null;
        const [head, body = ''] = raw.split('\n\n');
        const h = (k) => head.match(new RegExp(`^${k}: (.*)$`, 'mi'))?.[1] || '';
        const subject = h('Subject').replace(/=\?UTF-8\?B\?(.*?)\?=/g, (_, b) => Buffer.from(b, 'base64').toString());
        console.log(`\n✉  Mock mail to ${h('To')} – ${subject}\n${Buffer.from(body.replace(/\s/g, ''), 'base64').toString().replace(/^/gm, '   ')}`);
        say('250 queued');
        continue;
      }
      if (authStep === 1) { authStep = 2; say('334 UGFzc3dvcmQ6'); continue; }
      if (authStep === 2) { authStep = 0; say('235 ok'); continue; }
      const cmd = line.split(' ')[0].toUpperCase();
      if (cmd === 'EHLO') { say('250-mock-smtp'); say('250 AUTH PLAIN LOGIN'); }
      else if (cmd === 'AUTH') { if (/LOGIN/i.test(line)) { authStep = 1; say('334 VXNlcm5hbWU6'); } else say('235 ok'); }
      else if (cmd === 'DATA') { data = []; say('354 go ahead'); }
      else if (cmd === 'QUIT') { say('221 bye'); sock.end(); }
      else if (cmd === 'RCPT' && /bounce@/i.test(line)) say('550 no such user');
      else say('250 ok');
    }
  });
  sock.on('error', () => {});
}).listen(12525, () => console.log('Mock SMTP:   localhost:12525  (no encryption)'));
