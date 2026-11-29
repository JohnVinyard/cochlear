
# 1. train. With --dict-path dicts_topk.npz it continues from those, but counts from 0, since that file has no step count
.venv/bin/python jax_multiband_mp.py --dict-path dicts.npz --max-steps 10000

# 2. publish the dictionaries as sprites
.venv/bin/python mp_sprs.py publish-dictionary --dict-path dicts.npz

```
dictionaries 9122389200a0f703: 7 sprites, 37.0MB
published https://matching-pursuit-sprs.s3.amazonaws.com/dictionaries/9122389200a0f703/manifest.json

```

# 3. encode MusicNet (~30 min)
.venv/bin/python jax_multiband_mp.py --mode encode --dict-path dicts.npz --out-dir encoded/musicnet

# 4. upload the documents and add the formats; try one first, then drop --limit
.venv/bin/python mp_sprs.py publish-encodings --encoded-dir encoded/musicnet --limit 1
Each step skips what's already done, so reruns are safe. publish-encodings refuses encodings whose dictionaries haven't been published. Each format's metadata records the codec version, sizes, dictionary URL and hash, event count, SNR and naive bitrate.