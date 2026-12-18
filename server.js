const express = require('express');
const multer = require('multer');
const fs = require('fs');
const csv = require('csv-parser');
const yts = require('yt-search');
const youtubedl = require('youtube-dl-exec');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const app = express();
const upload = multer({ dest: 'uploads/' });

app.use(express.static('.'));
app.use(express.urlencoded({ extended: true }));
const progress = { total: 0, done: 0, current: null, log: [] };

function resetProgress(total) {
  progress.total = total;
  progress.done = 0;
  progress.current = null;
  progress.log = [];
}

function pushLog(status, message, extra = {}) {
  progress.log.push({ status, message, ...extra });
}

// ---------- SMALL HELPERS ----------

function normalizeQuality(q) {
  if (!q) return '0';
  q = String(q).trim().toLowerCase();
  if (q === 'best' || q === '0') return '0';
  if (/^\d+$/.test(q)) return q + 'K';
  if (/^\d+k$/.test(q)) return q.toUpperCase();
  return '0';
}

// Used for anything that becomes a file or folder name on disk (track
// filenames, playlist folder names) so sanitization stays consistent
// wherever we build a path.
function sanitizeForFilename(text) {
  return String(text)
  .replace(/[\/\\?%*:|"<>]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();
}

// ---- CSV field lookup ----

function normalizeKey(k) {
  return String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function buildNormalizedRow(row) {
  const map = {};
  for (const key of Object.keys(row)) {
    map[normalizeKey(key)] = row[key];
  }
  return map;
}

function getField(normRow, candidates) {
  for (const key of candidates) {
    const val = normRow[normalizeKey(key)];
    if (val != null) {
      const s = String(val).trim();
      if (s) return s;
    }
  }
  return '';
}

function getTitle(normRow) {
  return getField(normRow, [
    'title', 'track', 'track name', 'trackName', 'name', 'song', 'song name'
  ]);
}

function getArtist(normRow) {
  return getField(normRow, [
    'artist', 'artists', 'artist name', 'artist name(s)', 'artist names',
                  'singer', 'performer'
  ]);
}

function primaryArtist(artistField) {
  return artistField.split(/,|;|&|\bfeat\.?\b|\bft\.?\b/i)[0].trim() || artistField;
}

function getYear(normRow) {
  const directYearRaw = getField(normRow, [
    'year', 'release year', 'published year'
  ]);
  if (directYearRaw) {
    const m = String(directYearRaw).match(/\d{4}/);
    if (m) return m[0];
  }
  const albumDateRaw = getField(normRow, [
    'album date', 'album release date', 'release date', 'released at', 'date'
  ]);
  if (albumDateRaw) {
    const m = String(albumDateRaw).match(/\d{4}/);
    if (m) return m[0];
  }
  return '';
}

function getGenre(normRow) {
  return getField(normRow, ['genre', 'genres', 'style', 'mood']);
}

function getAlbum(normRow) {
  return getField(normRow, ['album', 'album name', 'record', 'release']);
}

function getPlaylist(normRow) {
  return getField(normRow, ['playlist name', 'playlist']);
}

function buildTrackPaths(tempFolder, playlistName, artist, title) {
  const folder = playlistName
  ? `${tempFolder}/${sanitizeForFilename(playlistName)}`
  : tempFolder;
  const base = sanitizeForFilename(`${artist} - ${title}`);
  return {
    folder,
    outputTemplate: `${folder}/${base}.%(ext)s`,
    opusPath: `${folder}/${base}.opus`,
  };
}

function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', args);
    ff.stderr.on('data', (d) => process.stderr.write(d.toString()));
    ff.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code} (args: ${args.join(' ')})`));
    });
    ff.on('error', reject);
  });
}

async function createZip() {
  const mod = await import('archiver');
  if (typeof mod.ZipArchive === 'function') return new mod.ZipArchive();
  return mod.default('zip');
}

const YTDLP_BASE_FLAGS = { jsRuntimes: 'node' };

// ---------- DOWNLOAD ----------

function downloadOPUS(url, outputTemplate, userQuality) {
  const audioQuality = normalizeQuality(userQuality);
  return youtubedl(url, {
    extractAudio: true,
    audioFormat: 'opus',
    audioQuality,
    noPlaylist: true,
    output: outputTemplate,
    format: 'bestaudio/best',
      retries: 5,
      ...YTDLP_BASE_FLAGS,
  });
}

function fetchVideoInfo(url) {
  return youtubedl(url, {
    dumpSingleJson: true,
    noPlaylist: true,
    skipDownload: true,
    ...YTDLP_BASE_FLAGS,
  });
}

async function expandIfPlaylist(url) {
  if (!/[?&]list=/i.test(url)) return [url];
  try {
    const info = await youtubedl(url, {
      dumpSingleJson: true,
      flatPlaylist: true,
      skipDownload: true,
      ...YTDLP_BASE_FLAGS,
    });
    if (info && Array.isArray(info.entries) && info.entries.length) {
      return info.entries
      .map((e) => e.url || (e.id ? `https://www.youtube.com/watch?v=${e.id}` : null))
      .filter(Boolean);
    }
  } catch (err) {
    console.log('[playlist-expand] failed, treating as single video:', err.message);
  }
  return [url];
}

function deriveTitleArtist(info) {
  const raw = (info && info.title) ? info.title.trim() : 'Unknown Title';
  const uploaderArtist = (info && (info.artist || info.uploader || info.channel)) || '';
  const m = raw.match(/^(.{1,80}?)\s*[-–—]\s*(.{1,120})$/);
  if (m) {
    return { title: m[2].trim(), artist: (uploaderArtist || m[1]).trim() };
  }
  return { title: raw, artist: uploaderArtist ? uploaderArtist.trim() : 'Unknown Artist' };
}

// ---------- COVER ART ----------

function u32be(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function buildPictureBlockBase64(imageBuffer, mimeType) {
  const mime = Buffer.from(mimeType, 'utf8');
  const block = Buffer.concat([
    u32be(3),               // picture type: 3 = "Cover (front)"
    u32be(mime.length),
                              mime,
                              u32be(0),
                              u32be(0),
                              u32be(0),
                              u32be(0),
                              u32be(0),
                              u32be(imageBuffer.length),
                              imageBuffer,
  ]);
  return block.toString('base64');
}

async function fetchThumbnail({ thumbnail, thumbnails = [], videoId }) {
  const candidates = [
    thumbnail,
    ...thumbnails,
    videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : null,
  ].filter(Boolean);

  for (const url of candidates) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) continue;
      const buffer = Buffer.from(await resp.arrayBuffer());
      const mimeType = resp.headers.get('content-type') || 'image/jpeg';
      return { buffer, mimeType };
    } catch (err) {
      console.log('[thumbnail] failed to fetch', url, err.message);
    }
  }
  return null;
}

// ---------- METADATA ----------

function escapeFFMetadata(value) {
  return String(value)
  .replace(/\r\n?|\n/g, ' ')        // newlines would end the tag early
  .replace(/[\\=;#]/g, (c) => '\\' + c); // \ = ; # must be backslash-escaped
}

async function tagTrack(opusPath, meta, thumbnail) {
  const taggedPath = opusPath.replace(/\.opus$/i, '.tagged.opus');
  const metaPath = opusPath.replace(/\.opus$/i, '.ffmeta.txt');

  const lines = [';FFMETADATA1'];
  if (meta.title)  lines.push(`title=${escapeFFMetadata(meta.title)}`);
  if (meta.artist) lines.push(`artist=${escapeFFMetadata(meta.artist)}`);
  if (meta.album)  lines.push(`album=${escapeFFMetadata(meta.album)}`);
  if (meta.genre)  lines.push(`genre=${escapeFFMetadata(meta.genre)}`);
  if (meta.track)  lines.push(`track=${escapeFFMetadata(meta.track)}`);
  if (meta.year)   lines.push(`date=${escapeFFMetadata(meta.year)}`); // "date" is the standard Vorbis Comment field for year
  if (thumbnail) {
    const pictureBlock = buildPictureBlockBase64(thumbnail.buffer, thumbnail.mimeType);
    lines.push(`METADATA_BLOCK_PICTURE=${escapeFFMetadata(pictureBlock)}`);
  }

  try {
    await fs.promises.writeFile(metaPath, lines.join('\n') + '\n');
    await runFFmpeg([
      '-y',
      '-i', opusPath,
      '-f', 'ffmetadata', '-i', metaPath,
      '-map', '0:a',
      '-map_metadata', '1',
      '-c', 'copy',
      '-f', 'ogg',
      taggedPath,
    ]);
    await fs.promises.rename(taggedPath, opusPath);
  } finally {
    fs.promises.unlink(metaPath).catch(() => {});
    fs.promises.unlink(taggedPath).catch(() => {});
  }
}

// ---------- BANDCAMP ----------

const BANDCAMP_UA =
'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

function isBandcampUrl(u) {
  try {
    const { hostname, pathname } = new URL(u);
    // *.bandcamp.com, or a custom artist domain with a /track/ or /album/ path
    return /(^|\.)bandcamp\.com$/i.test(hostname) || /^\/(track|album)\/[^/]+/i.test(pathname);
  } catch {
    return false;
  }
}

function decodeHtmlEntities(str) {
  const named = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'" };
  return str.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    const v = named[e.toLowerCase()];
    return v !== undefined ? v : m;
  });
}

function extractTralbum(html) {
  const m = html.match(/data-tralbum=(?:"([^"]*)"|'([^']*)')/);
  if (!m) return null;
  try {
    return JSON.parse(decodeHtmlEntities(m[1] !== undefined ? m[1] : m[2]));
  } catch {
    return null;
  }
}

function extractLdJson(html) {
  const m = html.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

function extractMetaContent(html, property) {
  const a = new RegExp(`<meta[^>]+property=["']${property}["'][^>]+content=["']([^"']*)["']`, 'i');
  const b = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+property=["']${property}["']`, 'i');
  const m = html.match(a) || html.match(b);
  return m ? decodeHtmlEntities(m[1]) : '';
}

function firstYear(...values) {
  for (const v of values) {
    const m = String(v || '').match(/\b(\d{4})\b/);
    if (m) return m[1];
  }
  return '';
}

function absoluteUrl(u) {
  return u && u.startsWith('//') ? 'https:' + u : u;
}

function parseBandcampHtml(html) {
  const tr = extractTralbum(html);
  if (!tr) return null;

  const ld = extractLdJson(html) || {};
  const current = tr.current || {};
  const trackinfo = Array.isArray(tr.trackinfo) ? tr.trackinfo : [];
  const isAlbum = tr.item_type === 'album' || trackinfo.length > 1;
  const albumArtist = tr.artist || current.artist || 'Unknown Artist';
  const album = isAlbum ? (current.title || '') : ((ld.inAlbum && ld.inAlbum.name) || '');
  const year = firstYear(current.release_date, tr.album_release_date, ld.datePublished, current.publish_date);

  // Cover art candidates, best first: 1200px version of the page's own
  // og:image, the og:image as-is, then the URL built from art_id.
  const og = extractMetaContent(html, 'og:image');
  const artId = tr.art_id || current.art_id;
  const thumbs = [
    og ? og.replace(/_\d+\.(jpg|png)$/i, '_10.$1') : null,
    og || null,
    artId ? `https://f4.bcbits.com/img/a${artId}_10.jpg` : null,
    artId ? `https://f4.bcbits.com/img/a${artId}_5.jpg` : null,
  ].filter(Boolean);

  return trackinfo.map((t, i) => {
    const file = t.file || null;
    const streamUrl = file ? absoluteUrl(file['mp3-128'] || Object.values(file)[0]) : null;
    return {
      title: t.title || `Track ${i + 1}`,
      artist: t.artist || albumArtist,
      album,
      year,
      track: isAlbum ? String(t.track_num || i + 1) : '',
      streamUrl: streamUrl || null,
      thumbs,
      playlistName: isAlbum && album ? `${albumArtist} - ${album}` : '',
    };
  });
}

async function fetchText(url) {
  const resp = await fetch(url, { headers: { 'User-Agent': BANDCAMP_UA, 'Accept-Language': 'en' } });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} from ${new URL(url).hostname}`);
  return resp.text();
}


async function fetchBandcampItems(pageUrl) {
  const html = await fetchText(pageUrl);
  const direct = parseBandcampHtml(html);
  if (direct && direct.length) return direct;

  // Artist / label page: collect its album and track links.
  const links = new Set();
  for (const m of html.matchAll(/href=["'](\/(?:album|track)\/[^"'#?]+)["']/gi)) {
    links.add(new URL(m[1], pageUrl).href);
  }
  if (!links.size) return null;

  const items = [];
  for (const link of links) {
    try {
      const sub = parseBandcampHtml(await fetchText(link));
      if (sub) items.push(...sub);
    } catch (err) {
      console.log('[bandcamp] skipped', link, err.message);
    }
  }
  return items.length ? items : null;
}

async function downloadToFile(url, destPath) {
  const resp = await fetch(url, { headers: { 'User-Agent': BANDCAMP_UA } });
  if (!resp.ok || !resp.body) throw new Error(`stream download failed (HTTP ${resp.status})`);
  await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(destPath));
}

// Bandcamp's public stream is a 128 kbps MP3. By default we KEEP that file as-is
// (zero generation loss: the audio is copied, never re-encoded) and only write
// ID3 tags + cover art onto it. Set BANDCAMP_FORMAT=opus to convert to opus
// like the YouTube downloads instead, e.g.  BANDCAMP_FORMAT=opus npm start
const BANDCAMP_KEEP_ORIGINAL_MP3 = String(process.env.BANDCAMP_FORMAT || 'mp3').toLowerCase() !== 'opus';

function bandcampOpusKbps(userQuality) {
  const n = parseInt(normalizeQuality(userQuality), 10) || 128;
  return Math.min(n, 128);
}

// Writes ID3v2 tags and cover art onto an MP3 with `-c copy`, so the audio
// stream is untouched. The cover goes in as a second input FILE (not a command-
// line argument), which keeps us clear of the E2BIG limit.
async function tagMp3(srcPath, destPath, meta, thumbnail) {
  const coverPath = destPath.replace(/\.mp3$/i, thumbnail && /png/i.test(thumbnail.mimeType) ? '.cover.png' : '.cover.jpg');
  const args = ['-y', '-i', srcPath];
  if (thumbnail) {
    await fs.promises.writeFile(coverPath, thumbnail.buffer);
    args.push('-i', coverPath);
  }
  args.push('-map', '0:a');
  if (thumbnail) args.push('-map', '1:v');
  args.push('-c', 'copy', '-id3v2_version', '3');
  if (thumbnail) args.push('-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)');
  if (meta.title)  args.push('-metadata', `title=${meta.title}`);
  if (meta.artist) args.push('-metadata', `artist=${meta.artist}`);
  if (meta.album)  args.push('-metadata', `album=${meta.album}`);
  if (meta.track)  args.push('-metadata', `track=${meta.track}`);
  if (meta.year)   args.push('-metadata', `date=${meta.year}`);
  args.push('-f', 'mp3', destPath);

  try {
    await runFFmpeg(args);
  } finally {
    fs.promises.unlink(coverPath).catch(() => {});
  }
}

async function bandcampDownloadAndTag(tempFolder, item, userQuality) {
  const { folder, opusPath } = buildTrackPaths(tempFolder, item.playlistName, item.artist, item.title);
  fs.mkdirSync(folder, { recursive: true });
  const base = opusPath.replace(/\.opus$/i, '');
  const srcPath = `${base}.src.mp3`;
  const meta = {
    title: item.title, artist: item.artist, album: item.album,
    year: item.year, track: item.track, genre: '',
  };

  try {
    const [, thumbnail] = await Promise.all([
      downloadToFile(item.streamUrl, srcPath),
      fetchThumbnail({ thumbnails: item.thumbs }),
    ]);

    if (BANDCAMP_KEEP_ORIGINAL_MP3) {
      const mp3Path = `${base}.mp3`;
      try {
        await tagMp3(srcPath, mp3Path, meta, thumbnail);
      } catch (err) {
        fs.promises.unlink(mp3Path).catch(() => {}); // no half-written file in the zip
        throw err;
      }
      return { filePath: mp3Path, hasCover: !!thumbnail };
    }

    try {
      await runFFmpeg(['-y', '-i', srcPath, '-vn', '-c:a', 'libopus', '-b:a', `${bandcampOpusKbps(userQuality)}k`, opusPath]);
    } catch (err) {
      fs.promises.unlink(opusPath).catch(() => {});
      throw err;
    }
    await tagTrack(opusPath, meta, thumbnail);
    return { filePath: opusPath, hasCover: !!thumbnail };
  } finally {
    fs.promises.unlink(srcPath).catch(() => {});
  }
}

async function downloadAndTag(tempFolder, { title, artist, album, year, genre, playlistName, videoUrl, thumbSource }, userQuality) {
  const { folder, outputTemplate, opusPath } = buildTrackPaths(tempFolder, playlistName, artist, title);
  fs.mkdirSync(folder, { recursive: true });

  const [, thumbnail] = await Promise.all([
    downloadOPUS(videoUrl, outputTemplate, userQuality),
                                          fetchThumbnail(thumbSource),
  ]);

  await tagTrack(opusPath, { title, artist, album, year, genre }, thumbnail);
  return { opusPath, hasCover: !!thumbnail };
}

app.get('/progress', (req, res) => {
  const since = Math.max(0, parseInt(req.query.since, 10) || 0);
  res.json({
    total: progress.total,
    done: progress.done,
    current: progress.current,
    log: progress.log.slice(since),
           logLength: progress.log.length,
  });
});

// ---------- UPLOAD ROUTE ----------

app.post('/upload', upload.single('csv'), async (req, res) => {
  const body = req.body || {}; // Express 5: req.body is undefined unless a parser set it
  const mode = body.mode === 'urls' ? 'urls' : 'csv';
  const userQuality = body.quality || '0';
  const tempFolder = 'opuss_' + Date.now();
  fs.mkdirSync(tempFolder, { recursive: true });

  const finishAndSendZip = async () => {
    setTimeout(() => {
      progress.total = 0;
      progress.done = 0;
      progress.current = null;
      progress.log = [];
    }, 60000);

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename=songs.zip');
    const zip = await createZip();
    zip.pipe(res);
    zip.directory(tempFolder, false);
    await zip.finalize();

    res.on('finish', () => {
      fs.promises.rm(tempFolder, { recursive: true, force: true }).catch(() => {});
    });
  };

  // ---------------- URL MODE ----------------
  if (mode === 'urls') {
    if (req.file) fs.promises.unlink(req.file.path).catch(() => {});

    const rawUrls = String(body.urls || '');
    const urlList = rawUrls.split(/\r?\n|,/).map((u) => u.trim()).filter(Boolean);

    if (!urlList.length) {
      return res.status(400).json({ error: 'No YouTube URLs provided.' });
    }


    resetProgress(0);
    const items = [];
    const reasons = [];

    for (const u of urlList) {
      if (isBandcampUrl(u)) {
        try {
          pushLog('start', `Reading Bandcamp page: ${u}`);
          const bc = await fetchBandcampItems(u);
          if (bc && bc.length) {
            items.push(...bc.map((t) => ({ kind: 'bandcamp', ...t })));
            pushLog('start', `Found ${bc.length} Bandcamp track${bc.length === 1 ? '' : 's'}`);
            continue;
          }
          pushLog('skip', `No Bandcamp track data at ${u}; trying yt-dlp instead`);
        } catch (err) {
          pushLog('error', `Bandcamp page failed (${u}): ${err.message}`);
          reasons.push(err.message);
          continue;
        }
      }
      for (const v of await expandIfPlaylist(u)) items.push({ kind: 'youtube', url: v });
    }

    if (!items.length) {
      fs.promises.rm(tempFolder, { recursive: true, force: true }).catch(() => {});
      return res.status(400).json({
        error: 'Nothing downloadable found. ' + (reasons[0] || 'Check the URLs and try again.'),
      });
    }

    progress.total = items.length;
    progress.done = 0;


    for (const item of items) {
      if (item.kind === 'bandcamp') {
        const { title, artist } = item;
        progress.current = { title, artist };
        try {
          if (!item.streamUrl) {
            pushLog('skip', `"${title}" — ${artist} isn't streamable on Bandcamp (purchase required)`, { title, artist });
            continue; // `finally` below still counts it as done
          }
          pushLog('start', `Downloading "${title}" — ${artist} (Bandcamp${BANDCAMP_KEEP_ORIGINAL_MP3 ? ', original MP3' : ''})...`, { title, artist });
          const { hasCover } = await bandcampDownloadAndTag(tempFolder, item, userQuality);
          pushLog('success', `Done: "${title}" — ${artist}${hasCover ? '' : ' (no cover art found)'}`, { title, artist });
        } catch (err) {
          pushLog('error', `Failed "${title}" — ${artist}: ${err.message}`, { title, artist });
          console.log('[error]', err.message);
        } finally {
          progress.done++;
          progress.current = null;
        }
        continue;
      }

      const videoUrl = item.url;
      progress.current = { title: videoUrl, artist: '' };
      try {
        pushLog('start', `Fetching info for ${videoUrl}...`);
        const info = await fetchVideoInfo(videoUrl);
        const { title, artist } = deriveTitleArtist(info);
        progress.current = { title, artist };
        pushLog('start', `Downloading "${title}" — ${artist}...`, { title, artist });

        const { hasCover } = await downloadAndTag(tempFolder, {
          title, artist, album: '', year: '', genre: '', playlistName: '',
          videoUrl,
          thumbSource: { thumbnail: info && info.thumbnail, videoId: info && info.id },
        }, userQuality);

        pushLog('success', `Done: "${title}" — ${artist}${hasCover ? '' : ' (no cover art found)'}`, { title, artist });
      } catch (err) {
        pushLog('error', `Failed (${videoUrl}): ${err.message}`, {});
        console.log('[error]', err.message);
      } finally {
        progress.done++;
        progress.current = null;
      }
    }

    return await finishAndSendZip();
  }

  // ---------------- CSV MODE ----------------
  if (!req.file) {
    return res.status(400).json({ error: 'No CSV file provided.' });
  }

  const csvPath = req.file.path;
  const songs = [];

  fs.createReadStream(csvPath)
  .pipe(csv())
  .on('data', (row) => songs.push(row))
  .on('end', async () => {
    // The CSV only needs to be read into `songs`; drop the upload now.
    fs.promises.unlink(csvPath).catch(() => {});

    resetProgress(songs.length);

    for (const rawRow of songs) {
      const s = buildNormalizedRow(rawRow);
      const title = getTitle(s);
      const artist = getArtist(s);
      const album = getAlbum(s);
      const year = getYear(s);
      const genre = getGenre(s);
      const playlist = getPlaylist(s);

      if (!title || !artist) {
        pushLog('skip', `Skipped a row (couldn't find a title/artist column)`);
        progress.done++;
        continue;
      }

      progress.current = { title, artist };

      try {
        const query = `${title} ${primaryArtist(artist)}`;
        pushLog('start', `Searching "${title}" — ${artist}...`, { title, artist });
        const results = await yts(query);
        const video = results.videos[0];
        if (!video) {
          pushLog('skip', `No YouTube match for "${title}" — ${artist}`, { title, artist });
          progress.done++;
          progress.current = null;
          continue;
        }

        pushLog('start', `Downloading "${title}" — ${artist}...`, { title, artist });
        const { hasCover } = await downloadAndTag(tempFolder, {
          title, artist, album, year, genre, playlistName: playlist,
          videoUrl: video.url,
          thumbSource: { thumbnail: video.thumbnail || video.image, videoId: video.videoId },
        }, userQuality);

        pushLog('success', `Done: "${title}" — ${artist}${hasCover ? '' : ' (no cover art found)'}`, { title, artist });
      } catch (err) {
        pushLog('error', `Failed "${title}" — ${artist}: ${err.message}`, { title, artist });
        console.log('[error]', err.message);
      } finally {
        progress.done++;
        progress.current = null;
      }
    }

    await finishAndSendZip();
  });
});

// ---------- START SERVER ----------

function ffmpegAvailable() {
  return new Promise((resolve) => {
    const p = spawn('ffmpeg', ['-version']);
    p.on('error', () => resolve(false));
    p.on('close', (code) => resolve(code === 0));
  });
}

(async () => {
  if (!(await ffmpegAvailable())) {
    console.error(
      '\nffmpeg was not found on your PATH, and ZipifyTunes needs it for tagging.\n' +
      '  macOS:   brew install ffmpeg\n' +
      '  Ubuntu:  sudo apt install ffmpeg\n' +
      '  Windows: winget install Gyan.FFmpeg\n' +
      'Install it, open a new terminal, and run again.\n'
    );
    process.exit(1);
  }
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`Server running at http://localhost:${PORT}`));
})();
