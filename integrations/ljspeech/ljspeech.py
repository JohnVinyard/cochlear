"""
Ingests the LJ Speech dataset (https://keithito.com/LJ-Speech-Dataset/) into Cochlea.

    python integrations/ljspeech/ljspeech.py --data-dir ~/workspace/audio-data/LJSpeech-1.1

The dataset is 13,100 short clips of one speaker reading from 7 non-fiction
books. Only the clips in the audio mirror's S3 bucket are ingested. For each,
this registers a sound and creates three annotations, all created by the API
key's user (a bot; see `yarn cli create-bot`):

- `ljspeech-transcription@1` (text, whole sound): the words spoken, as printed
- `ljspeech-metadata@1` (kv, whole sound): the clip's id, and the normalized
  transcription (numbers, ordinals and monetary units written out as words)
- `tags@1` (whole sound): `speech`

It's idempotent. Sounds are unique by audio URL, and annotations are matched
by content (`cochlea_client.content_key`). The bot's annotations on each sound
are made to be exactly the ones above. A second run creates nothing, a run
that died part-way through picks up where it left off, and clips added to the
bucket later are picked up by the next run.

Downloading the dataset isn't this script's job. `--data-dir` must hold:

    metadata.csv
    wavs/{id}.wav     (optional; saves fetching the WAV's header from the mirror)
"""

from __future__ import annotations

import argparse
import io
import os
import sys
import time
import wave
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path

import requests

from cochlea_client import CochleaClient, SyncResult

AUDIO_BASE_URL = "https://lj-speech.s3.us-east-1.amazonaws.com"
INFO_URL = "https://keithito.com/LJ-Speech-Dataset/"
# The dataset is in the public domain, which CC0 is the closest license type to
LICENSE = "https://creativecommons.org/publicdomain/zero/1.0"

TRANSCRIPTION_SCHEMA = "ljspeech-transcription@1"
METADATA_SCHEMA = "ljspeech-metadata@1"
TAGS_SCHEMA = "tags@1"
TAGS = ["speech"]

#: ref -> (kind, description)
SCHEMAS = {
    TRANSCRIPTION_SCHEMA: ("text", "The words spoken in an LJ Speech clip, as printed in the book being read."),
    METADATA_SCHEMA: (
        "kv",
        "An LJ Speech clip's entry in metadata.csv: ljspeech_id (e.g. LJ002-0175) and normalized_transcription "
        "(the transcription with numbers, ordinals and monetary units expanded into words). "
        f"The transcription as printed is in {TRANSCRIPTION_SCHEMA}.",
    ),
}

HEADER_BYTES = 4096
MIN_HEADER_BYTES = 44  # RIFF + fmt + the data chunk's header


# ---------------------------------------------------------------------------
# Reading the dataset
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Clip:
    id: str
    transcription: str
    normalized_transcription: str

    @property
    def file(self) -> str:
        return f"{self.id}.wav"


def load_clips(data_dir: Path) -> list[Clip]:
    path = data_dir / "metadata.csv"
    if not path.exists():
        raise SystemExit(f"{path} not found; is --data-dir right?")
    clips = []
    # Not really CSV: fields are separated by pipes, and quotes are just quotes
    with open(path, encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            if not line.strip():
                continue
            fields = line.rstrip("\r\n").split("|")
            if len(fields) != 3:
                raise SystemExit(f"{path}:{n}: expected 3 fields, not {len(fields)}")
            clips.append(Clip(*fields))
    return sorted(clips, key=lambda c: c.id)


def list_bucket(base_url: str) -> dict[str, int]:
    """Every key in the mirror's S3 bucket, with its size in bytes"""
    sizes: dict[str, int] = {}
    ns = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}
    params = {"list-type": "2"}
    while True:
        resp = requests.get(base_url.rstrip("/") + "/", params=params, timeout=60)
        resp.raise_for_status()
        root = ET.fromstring(resp.content)
        for item in root.findall("s3:Contents", ns):
            sizes[item.findtext("s3:Key", namespaces=ns)] = int(item.findtext("s3:Size", namespaces=ns))
        token = root.findtext("s3:NextContinuationToken", namespaces=ns)
        if root.findtext("s3:IsTruncated", namespaces=ns) != "true" or not token:
            return sizes
        params["continuation-token"] = token


@dataclass(frozen=True)
class WavInfo:
    frames: int
    sample_rate: int
    channels: int
    bits_per_sample: int
    size_bytes: int

    @property
    def duration_seconds(self) -> float:
        return self.frames / self.sample_rate


def parse_wav_header(head: bytes, size_bytes: int) -> WavInfo:
    """
    What a WAV's header says, from the start of the file. Raises ValueError if
    the file is shorter than its header says: sounds are immutable, so
    registering a half-uploaded file would get its duration wrong for good.
    """
    try:
        with wave.open(io.BytesIO(head)) as w:
            info = WavInfo(frames=w.getnframes(), sample_rate=w.getframerate(), channels=w.getnchannels(),
                           bits_per_sample=w.getsampwidth() * 8, size_bytes=size_bytes)
    except (wave.Error, EOFError) as e:
        raise ValueError(f"not a readable WAV file: {e}") from e
    expected = MIN_HEADER_BYTES + info.frames * info.channels * info.bits_per_sample // 8
    if size_bytes < expected:
        raise ValueError(f"truncated: {size_bytes} bytes, but its header says at least {expected}")
    if not info.frames:
        raise ValueError("no audio")
    return info


def read_wav_info(local: Path, url: str, size_bytes: int) -> WavInfo:
    """The mirrored file's header, read from the local copy if that's the same size"""
    if local.exists() and local.stat().st_size == size_bytes:
        with open(local, "rb") as f:
            head = f.read(HEADER_BYTES)
    else:
        resp = requests.get(url, headers={"Range": f"bytes=0-{HEADER_BYTES - 1}"}, timeout=60)
        resp.raise_for_status()
        head = resp.content
    return parse_wav_header(head, size_bytes)


# ---------------------------------------------------------------------------
# Mapping to Cochlea
# ---------------------------------------------------------------------------


def audio_url_for(clip: Clip, audio_base_url: str) -> str:
    return f"{audio_base_url.rstrip('/')}/{clip.file}"


def sound_for(clip: Clip, wav: WavInfo, audio_base_url: str) -> dict:
    """The sound, with its original as a format (docs/sound-formats.md)"""
    audio_url = audio_url_for(clip, audio_base_url)
    return {
        "audio_url": audio_url,
        "license_type": LICENSE,
        "duration_seconds": wav.duration_seconds,
        "title": f"{clip.id}: {clip.transcription}",
        "info_url": INFO_URL,
        "formats": [{
            "url": audio_url,
            "mime_type": "audio/wav",
            "metadata": {
                "sample_rate": wav.sample_rate,
                "channels": wav.channels,
                "bit_depth": wav.bits_per_sample,
                "sample_format": "int",  # the `wave` module reads only PCM
                "size_bytes": wav.size_bytes,
            },
        }],
    }


def annotations_for(clip: Clip) -> list[dict]:
    return [
        {"schema": TRANSCRIPTION_SCHEMA, "text": clip.transcription},
        {"schema": METADATA_SCHEMA,
         "kv": {"ljspeech_id": clip.id, "normalized_transcription": clip.normalized_transcription}},
        {"schema": TAGS_SCHEMA, "tags": TAGS},
    ]


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def parse_args(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--data-dir", type=Path, default=os.environ.get("LJSPEECH_DATA_DIR"),
                   help="local copy of the dataset (env LJSPEECH_DATA_DIR)")
    p.add_argument("--api-url", default=os.environ.get("COCHLEA_API_URL", "http://localhost:8080/v1"),
                   help="env COCHLEA_API_URL; default %(default)s")
    p.add_argument("--api-key", default=os.environ.get("COCHLEA_API_KEY"),
                   help="a bot user's API key (env COCHLEA_API_KEY); see `yarn cli create-bot`")
    p.add_argument("--audio-base-url", default=AUDIO_BASE_URL,
                   help="the mirror's S3 bucket, with the audio at {base}/{id}.wav; default %(default)s")
    p.add_argument("--ids", type=lambda s: {x for x in s.split(",") if x},
                   help="only these clips, e.g. LJ002-0175,LJ002-0176")
    p.add_argument("--limit", type=int, help="only the first N mirrored clips (by id)")
    p.add_argument("--access", choices=("public", "private"), default="public",
                   help="who can see new annotations; default %(default)s")
    p.add_argument("--dry-run", action="store_true", help="read and map everything, but don't call the API")
    args = p.parse_args(argv)
    if not args.data_dir:
        p.error("--data-dir (or LJSPEECH_DATA_DIR) is required")
    if not args.dry_run and not args.api_key:
        p.error("--api-key (or COCHLEA_API_KEY) is required")
    return args


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    data_dir = args.data_dir.expanduser()
    all_clips = load_clips(data_dir)
    bucket = list_bucket(args.audio_base_url)
    clips = [c for c in all_clips if c.file in bucket]
    print(f"{len(all_clips)} clips in metadata.csv; {len(clips)} mirrored", file=sys.stderr)
    if args.ids:
        unknown = args.ids - {c.id for c in clips}
        if unknown:
            raise SystemExit(f"not mirrored: {', '.join(sorted(unknown))}")
        clips = [c for c in clips if c.id in args.ids]
    if args.limit is not None:
        clips = clips[: args.limit]

    client = None if args.dry_run else CochleaClient(args.api_url, args.api_key)
    if client:
        me = client.me()
        print(f"ingesting {len(clips)} clips as {me['user_name']} (user {me['id']})", file=sys.stderr)
        for ref, (kind, description) in SCHEMAS.items():
            client.ensure_schema(ref, kind, description=description)

    access = "*" if args.access == "public" else None
    totals = SyncResult()
    started, skipped = time.monotonic(), []
    for n, clip in enumerate(clips, 1):
        prefix = f"[{n}/{len(clips)}] {clip.id}"
        try:
            wav = read_wav_info(data_dir / "wavs" / clip.file, audio_url_for(clip, args.audio_base_url),
                                bucket[clip.file])
        except (requests.RequestException, ValueError) as e:
            print(f"{prefix} skipped: {e}", file=sys.stderr)
            skipped.append(clip.id)
            continue
        sound = sound_for(clip, wav, args.audio_base_url)
        annotations = annotations_for(clip)
        if not client:
            print(f"{prefix} ({wav.duration_seconds:.2f}s) {clip.transcription}", flush=True)
            continue

        created = client.create_sound(**sound)
        if created["created_by"] != me["id"]:
            print(f"{prefix} warning: sound {created['id']} was registered by user {created['created_by']}, "
                  "so it won't show up in this bot's sound feed", file=sys.stderr)
        if abs(created["duration_seconds"] - wav.duration_seconds) > 0.01:
            print(f"{prefix} warning: sound {created['id']} has duration {created['duration_seconds']}s, "
                  f"but the audio is {wav.duration_seconds}s", file=sys.stderr)
        result = client.sync_annotations(created["id"], annotations, access=access, prune=True)
        totals += result
        print(f"{prefix} sound {created['id']}: {result.created} annotations created, "
              f"{result.existing} already there, {result.deleted} replaced", flush=True)

    if client:
        elapsed = time.monotonic() - started
        print(f"done in {elapsed:.0f}s: {len(clips) - len(skipped)} sounds, {totals.created} annotations created, "
              f"{totals.existing} already there, {totals.deleted} replaced", file=sys.stderr)
    if skipped:
        print(f"{len(skipped)} skipped: {', '.join(skipped)}", file=sys.stderr)
    return 1 if skipped else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
