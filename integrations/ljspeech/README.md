# LJ Speech

[LJ Speech](https://keithito.com/LJ-Speech-Dataset/) (public domain) has
13,100 clips, 1 to 10 seconds long, of one speaker reading from 7 non-fiction
books, with a transcription of each. The audio is referenced from the mirror
at `https://lj-speech.s3.us-east-1.amazonaws.com/{id}.wav`.

**Only the clips in the mirror's bucket are imported** (8,190 as of December
2026). If more are uploaded, a re-run adds them.

| Annotation | Schema | Per clip |
|---|---|---|
| The words spoken, as printed | `ljspeech-transcription@1` (text, whole sound) | 1 |
| `ljspeech_id`, and `normalized_transcription` (numbers, ordinals and monetary units written out as words) | `ljspeech-metadata@1` (kv, whole sound) | 1 |
| `speech` | `tags@1` (whole sound) | 1 |

Each sound also lists its original recording as a **format**
([`docs/sound-formats.md`](../../docs/sound-formats.md)): `audio/wav`, with
`sample_rate`, `channels`, `bit_depth`, `sample_format` and `size_bytes` (all
are 22.05 kHz, mono, 16-bit).

Durations come from the WAV headers: the local copy's if it's the same size as
the mirror's, and otherwise a ranged GET of the mirror's first 4 KB. A file
that's shorter than its header says is skipped, and the script exits with 1,
because sounds are immutable and its duration would be wrong for good.
`LJ037-0013` is currently truncated in the mirror; upload it again and re-run.

**License:** `https://creativecommons.org/publicdomain/zero/1.0`, the closest
license type to the public domain.

## Running it

```bash
python3 -m venv .venv && .venv/bin/pip install -e clients/python   # once
export COCHLEA_API_KEY=$(docker compose exec -T api yarn -s cli create-bot ljspeech \
    --about "Imports the LJ Speech dataset" --info-url https://keithito.com/LJ-Speech-Dataset/)

.venv/bin/python integrations/ljspeech/ljspeech.py --data-dir ~/workspace/audio-data/LJSpeech-1.1
```

| Option | |
|---|---|
| `--data-dir` (env `LJSPEECH_DATA_DIR`) | local copy of the dataset: `metadata.csv`, and optionally `wavs/` (read only for the WAV headers) |
| `--api-url` (env `COCHLEA_API_URL`) | default `http://localhost:8080/v1` |
| `--api-key` (env `COCHLEA_API_KEY`) | the bot's key |
| `--audio-base-url` | the mirror's bucket; default `https://lj-speech.s3.us-east-1.amazonaws.com` |
| `--ids LJ002-0175,LJ002-0176`, `--limit N` | a subset |
| `--access public\|private` | default `public` |
| `--dry-run` | read and map everything, but don't call the API |

A re-run creates nothing. The bot's annotations on each sound are kept to
exactly the three above (`sync_annotations(prune=True)`), so if the mapping
changes, a re-run replaces the old ones.

## Some queries

```bash
H="Authorization: Bearer $COCHLEA_API_KEY"
curl -H "$H" "localhost:8080/v1/sounds?created_by=<bot id>"
curl -H "$H" "localhost:8080/v1/annotations?schema=ljspeech-transcription@1&q=forty+shillings"
curl -H "$H" "localhost:8080/v1/annotations?schema=ljspeech-metadata@1&prop=ljspeech_id:LJ002-0175"
```
