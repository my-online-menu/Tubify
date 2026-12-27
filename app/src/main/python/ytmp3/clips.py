"""Short silent video loops for the full-screen player.

YouTube's video-only MP4s are a header, an index and ~5 second pieces that each
start on a keyframe. We fetch the header and two neighbouring pieces, then shift
their timestamps to zero, which gives a small playable MP4 without ffmpeg.
"""
import struct
import time

CLIP_SECONDS = 8          # rounded up to whole pieces
MAX_BYTES = 3_000_000     # above this, use the next smaller picture size
MIN_MOTION = 0.0005       # bytes per pixel of a typical frame; less is a still picture
CONTAINERS = (b"moov", b"trak", b"mdia", b"mvex", b"moof", b"traf")
ATTEMPTS = 6


class NoClip(Exception):
    """This video has nothing worth looping (a still picture or no MP4 video)."""


def _boxes(buf, start=0, end=None):
    """Yield (type, start, body start, end) for each MP4 box, containers included."""
    end = len(buf) if end is None else end
    while start + 8 <= end:
        size, kind = struct.unpack_from(">I4s", buf, start)
        head = 8
        if size == 1:
            size, head = struct.unpack_from(">Q", buf, start + 8)[0], 16
        if size < head or start + size > end:
            return
        yield kind, start, start + head, start + size
        if kind in CONTAINERS:
            yield from _boxes(buf, start + head, start + size)
        start += size


def _read_index(buf):
    """Return (header bytes, timescale, [(offset, size, duration), ...])."""
    header_end = 0
    for kind, start, body, end in _boxes(buf):
        if kind == b"moov":
            header_end = end
        elif kind == b"sidx":
            version = buf[body]
            timescale = struct.unpack_from(">I", buf, body + 8)[0]
            if version == 0:
                first, at = struct.unpack_from(">I", buf, body + 16)[0], body + 20
            else:
                first, at = struct.unpack_from(">Q", buf, body + 20)[0], body + 28
            count = struct.unpack_from(">H", buf, at + 2)[0]
            offset, pieces = end + first, []
            for i in range(count):
                size, duration = struct.unpack_from(">II", buf, at + 4 + 12 * i)
                size &= 0x7FFFFFFF
                pieces.append((offset, size, duration))
                offset += size
            if not header_end or not timescale or not pieces:
                break
            return buf[:header_end], timescale, pieces
    raise NoClip("no index")


def _pick(pieces, timescale):
    """The busiest stretch, away from the intro and the end credits.
    More bytes per second means more movement."""
    total = sum(p[2] for p in pieces)
    best, best_rate, before = None, -1, 0
    for i, piece in enumerate(pieces):
        middle = 0.15 * total <= before <= 0.75 * total
        before += piece[2]
        window, length = [], 0
        for p in pieces[i:]:
            window.append(p)
            length += p[2]
            if length >= CLIP_SECONDS * timescale:
                break
        rate = sum(p[1] for p in window) / max(1, length)
        if (middle or best is None) and rate > best_rate:
            best, best_rate = window, rate if middle else -1
    return best


def _motion(media, pixels):
    """How much a typical frame changes, as bytes per pixel. Keyframes don't count
    much (median), so a still picture scores near 0 however detailed it is."""
    sizes = []
    for kind, _, body, end in _boxes(media):
        if kind != b"trun":
            continue
        flags = struct.unpack_from(">I", media, body)[0] & 0xFFFFFF
        count = struct.unpack_from(">I", media, body + 4)[0]
        at = body + 8 + 4 * bool(flags & 0x1) + 4 * bool(flags & 0x4)
        if not flags & 0x200:
            continue
        step = 4 * sum(bool(flags & bit) for bit in (0x100, 0x200, 0x400, 0x800))
        at += 4 * bool(flags & 0x100)
        if at + step * (count - 1) + 4 <= end:
            sizes += [struct.unpack_from(">I", media, at + step * i)[0] for i in range(count)]
    return sorted(sizes)[len(sizes) // 2] / max(1, pixels) if sizes else 1


def _start_at_zero(header, media):
    """Shift the pieces to time 0 and drop the full-length durations."""
    header, media = bytearray(header), bytearray(media)
    # Where the duration sits in each box, for version 0 and version 1.
    places = {b"mvhd": (16, 24), b"tkhd": (20, 28), b"mdhd": (16, 24), b"mehd": (4, 4)}
    for kind, _, body, _ in list(_boxes(header)):
        if kind in places:
            v1 = header[body] == 1
            struct.pack_into(">Q" if v1 else ">I", header, body + places[kind][v1], 0)
    first = None
    for kind, _, body, _ in list(_boxes(media)):
        if kind == b"tfdt":
            form = ">Q" if media[body] == 1 else ">I"
            t = struct.unpack_from(form, media, body + 4)[0]
            first = t if first is None else first
            struct.pack_into(form, media, body + 4, t - first)
    if first is None:
        raise NoClip("no pieces")
    return bytes(header + media)


def _formats(info):
    """Plain MP4 video streams, best first, at most 720 on the short side."""
    found = []
    for f in info.get("formats") or []:
        short = min(f.get("width") or 0, f.get("height") or 0)
        if (str(f.get("vcodec")).startswith("avc1") and f.get("acodec") == "none"
                and f.get("protocol") == "https" and 240 <= short <= 720):
            found.append((short, f))
    found.sort(key=lambda x: x[0], reverse=True)
    return [f for _, f in found]


def make_clip(url):
    """Return the bytes of a short MP4 loop. Raises NoClip, or a network error."""
    import yt_dlp
    from yt_dlp.networking import Request
    from yt_dlp.networking.exceptions import HTTPError

    def fetch(ydl, f, start, size):
        headers = {**(f.get("http_headers") or {}), "Range": f"bytes={start}-{start + size - 1}"}
        with ydl.urlopen(Request(f["url"], headers=headers)) as r:
            data = r.read()
        if len(data) > size:
            raise NoClip("no range support")
        return data

    # Same trouble as with songs: some sessions refuse everything after the first
    # 1 MB, and only a new session helps.
    for n in range(1, ATTEMPTS + 1):
        try:
            with yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True, "noplaylist": True}) as ydl:
                info = ydl.extract_info(url, download=False)
                formats = _formats(info)
                if not formats:
                    raise NoClip("no video")
                for f in formats:
                    header, timescale, pieces = _read_index(fetch(ydl, f, 0, 32768))
                    window = _pick(pieces, timescale)
                    size = sum(p[1] for p in window)
                    if size <= MAX_BYTES or f is formats[-1]:
                        break
                media = fetch(ydl, f, window[0][0], size)
                if len(media) != size:
                    raise OSError("clip is incomplete")
                motion = _motion(media, f["width"] * f["height"])
                if motion < MIN_MOTION:
                    raise NoClip(f"still picture ({motion:.4f})")
                return _start_at_zero(header, media)
        except HTTPError as e:
            if e.status != 403 or n == ATTEMPTS:
                raise
            time.sleep(max(0, n - 2))
