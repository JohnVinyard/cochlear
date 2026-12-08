use serde_json::json;

use super::*;

const RATE: f64 = 100.0;

fn doc(root: Value) -> Value {
    json!({ "format": "cochlea-codec", "version": "0.2", "root": root })
}

fn click() -> Audio {
    Audio::new(RATE, vec![1.0, 0.5])
}

fn decoder() -> Decoder {
    let mut d = Decoder::new(RATE);
    d.provide("click", click());
    d
}

fn sampler(url: &str) -> Value {
    json!({ "type": "sampler", "url": url })
}

fn at(t: f64, node: Value) -> Value {
    json!({ "time_seconds": t, "node": node })
}

fn onsets(samples: &[f32]) -> Vec<usize> {
    samples.iter().enumerate().filter(|(_, &s)| s == 1.0).map(|(i, _)| i).collect()
}

#[test]
fn sequences_samples_in_time() {
    let d = decoder();
    let document = d
        .parse_value(&doc(json!({ "type": "sequencer", "events": [at(0.0, sampler("click")), at(0.5, sampler("click"))] })))
        .unwrap();
    let audio = d.render(&document).unwrap().render_all();
    assert_eq!(audio.samples.len(), 52);
    assert_eq!(onsets(&audio.samples), vec![0, 50]);
}

#[test]
fn speed_compounds_through_nested_sequencers() {
    let d = decoder();
    // outer at speed 2: the inner sequencer starts at 1s / 2 = 0.5s; the
    // inner one, at speed 0.5, plays its event at 1s / (2 * 0.5) = 1s after that
    let inner = json!({ "type": "sequencer", "speed": 0.5, "events": [at(0.0, sampler("click")), at(1.0, sampler("click"))] });
    let document = d
        .parse_value(&doc(json!({ "type": "sequencer", "speed": 2, "events": [at(1.0, inner)] })))
        .unwrap();
    let rendering = d.render(&document).unwrap();
    let starts: Vec<_> = rendering.layout.iter().map(|n| (n.path.as_str(), n.start_seconds)).collect();
    assert_eq!(
        starts,
        vec![
            ("/root", 0.0),
            ("/root/events/0/node", 0.5),
            ("/root/events/0/node/events/0/node", 0.5),
            ("/root/events/0/node/events/1/node", 1.5),
        ]
    );
    let mut rendering = rendering;
    assert_eq!(onsets(&rendering.render_all().samples), vec![50, 150]);
}

#[test]
fn renders_one_node_in_context() {
    let d = decoder();
    let document = d
        .parse_value(&doc(json!({ "type": "sequencer", "events": [at(0.0, sampler("click")), at(0.3, sampler("click"))] })))
        .unwrap();
    let mut solo = d.render_node(&document, Some("/root/events/1/node")).unwrap();
    assert_eq!(solo.describe().start_seconds, 0.3);
    assert_eq!(solo.render_all().samples, vec![1.0, 0.5]);
    assert!(d.render_node(&document, Some("/root/events/9/node")).is_err());
}

#[test]
fn errors_point_at_the_problem() {
    let d = decoder();
    let err = |v: Value| d.parse_value(&v).err().unwrap();

    let e = err(doc(json!({ "type": "sequencer", "events": [at(0.0, json!({ "type": "theremin" }))] })));
    assert_eq!(e.path, "/root/events/0/node");
    assert!(e.message.contains("unknown type \"theremin\"") && e.message.contains("sampler, sequencer"), "{e}");

    let e = err(doc(json!({ "type": "sampler", "url": "click", "gian": 2 })));
    assert_eq!(e.path, "/root");
    assert!(e.message.contains("unknown field `gian`"), "{e}");

    let e = err(doc(json!({ "type": "sequencer", "events": [{ "time_seconds": -1, "node": sampler("click") }] })));
    assert_eq!(e.path, "/root/events/0");

    assert_eq!(err(json!({ "format": "mp3", "version": "0.1", "root": {} })).path, "/format");
    assert_eq!(err(json!({ "format": "cochlea-codec", "version": "1.0", "root": {} })).path, "/version");
}

#[test]
fn label_and_meta_are_allowed_on_any_node() {
    let d = decoder();
    let document = d
        .parse_value(&doc(json!({ "type": "sampler", "url": "click", "label": "kick", "meta": { "by": "me" } })))
        .unwrap();
    assert_eq!(document.root.label.as_deref(), Some("kick"));
}

#[test]
fn lists_resources_once_and_requires_them() {
    let mut d = Decoder::new(RATE);
    let document = d
        .parse_value(&doc(json!({ "type": "sequencer", "events": [
            at(0.0, json!({ "type": "sampler", "url": "a", "convolve": { "url": "room", "mix": 0.5 } })),
            at(1.0, sampler("a")),
        ] })))
        .unwrap();
    assert_eq!(document.resources(), vec!["a", "room"]);
    assert!(d.render(&document).err().unwrap().message.contains("resources not loaded: a, room"));
    d.provide("a", click());
    assert_eq!(d.missing_resources(&document), vec!["room"]);
}

#[test]
fn sampler_slices_and_processes() {
    let mut d = Decoder::new(RATE);
    d.provide("ramp", Audio::new(RATE, (0..100).map(|i| i as f32 / 100.0).collect()));
    d.provide("ir", Audio::new(RATE, vec![1.0, 0.0, 0.0]));
    let render = |node: Value| d.render(&d.parse_value(&doc(node)).unwrap()).unwrap().render_all().samples;

    let slice = render(json!({ "type": "sampler", "url": "ramp", "start_seconds": 0.1, "duration_seconds": 0.05, "gain": 2 }));
    assert_eq!(slice.len(), 5);
    assert!((slice[0] - 0.2).abs() < 1e-6);

    // an impulse IR at full mix is the identity, plus its tail
    let wet = render(json!({ "type": "sampler", "url": "ramp", "duration_seconds": 0.05, "convolve": { "url": "ir", "mix": 1 } }));
    assert_eq!(wet.len(), 7);
    assert!((wet[4] - 0.04).abs() < 1e-6 && wet[6].abs() < 1e-6);

    let past_end = d.parse_value(&doc(json!({ "type": "sampler", "url": "ramp", "start_seconds": 5 }))).unwrap();
    assert!(d.render(&past_end).err().unwrap().message.contains("past the end"));
}

#[test]
fn decodes_data_uris_natively() {
    let wav = audio::encode_wav_pcm16(&Audio::new(RATE, vec![0.5; 4]));
    let b64 = {
        const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut s = String::new();
        for chunk in wav.chunks(3) {
            let n = chunk.iter().enumerate().fold(0u32, |acc, (i, &b)| acc | (b as u32) << (16 - 8 * i));
            for i in 0..4 {
                s.push(if i <= chunk.len() { T[(n >> (18 - 6 * i)) as usize & 63] as char } else { '=' });
            }
        }
        s
    };
    let uri = format!("data:audio/wav;base64,{b64}");
    let mut d = Decoder::new(RATE);
    let document = d.parse_value(&doc(sampler(&uri))).unwrap();
    d.provide_data_uris(&document).unwrap();
    let samples = d.render(&document).unwrap().render_all().samples;
    assert_eq!(samples.len(), 4);
    assert!((samples[0] - 0.5).abs() < 1e-3);
}

#[test]
fn seeking_matches_rendering_from_the_start() {
    let d = decoder();
    let events: Vec<_> = (0..20).map(|i| at(i as f64 * 0.07, sampler("click"))).collect();
    let document = d.parse_value(&doc(json!({ "type": "sequencer", "events": events }))).unwrap();
    let full = d.render(&document).unwrap().render_all().samples;
    let mut r = d.render(&document).unwrap();
    r.seek(37);
    assert_eq!(r.render_all().samples, full[37..].to_vec());
}

#[test]
fn renders_in_small_blocks_like_an_audio_worklet() {
    let d = decoder();
    let events: Vec<_> = (0..20).map(|i| at(i as f64 * 0.013, sampler("click"))).collect();
    let document = d.parse_value(&doc(json!({ "type": "sequencer", "events": events }))).unwrap();
    let full = d.render(&document).unwrap().render_all().samples;
    let mut r = d.render(&document).unwrap();
    let mut blocks = Vec::new();
    let mut block = [0.0f32; 7];
    loop {
        let n = r.render(&mut block);
        blocks.extend_from_slice(&block[..n]);
        if n < block.len() {
            break;
        }
    }
    assert_eq!(blocks, full);
}

#[test]
fn modules_can_be_registered_once() {
    let mut d = Decoder::new(RATE);
    assert!(d.register(modules::Sampler).is_err());
    let names: Vec<_> = d.modules().into_iter().map(|m| m.type_name).collect();
    assert_eq!(names, vec!["excite", "sampler", "sequencer"]);
}

fn with_defs(defs: Value, root: Value) -> Value {
    json!({ "format": "cochlea-codec", "version": "0.2", "defs": defs, "root": root })
}

fn reference(name: &str) -> Value {
    json!({ "$ref": format!("#/defs/{name}") })
}

#[test]
fn a_pattern_can_be_defined_once_and_referenced() {
    let d = decoder();
    // the kick sound, and four of them on the beat, defined once...
    let defs = json!({
        "kick-sound": "click",
        "kick": { "type": "sampler", "label": "kick", "url": reference("kick-sound") },
        "four-kicks": { "type": "sequencer", "events": [
            at(0.0, reference("kick")), at(0.25, reference("kick")), at(0.5, reference("kick")), at(0.75, reference("kick"))
        ] },
    });
    // ...and played in two bars, the second relabelled
    let root = json!({ "type": "sequencer", "events": [
        at(0.0, reference("four-kicks")),
        at(1.0, json!({ "$ref": "#/defs/four-kicks", "label": "bar 2" })),
    ] });
    let document = d.parse_value(&with_defs(defs, root)).unwrap();
    assert_eq!(document.resources(), vec!["click"]);
    let mut rendering = d.render(&document).unwrap();
    let bar2 = rendering.layout.iter().find(|n| n.path == "/root/events/1/node").unwrap();
    assert_eq!(bar2.label.as_deref(), Some("bar 2"));
    assert_eq!(bar2.source, "/defs/four-kicks");
    assert_eq!(bar2.reference.as_deref(), Some("#/defs/four-kicks"));
    let kick = rendering.layout.iter().find(|n| n.path == "/root/events/1/node/events/2/node").unwrap();
    assert_eq!((kick.source.as_str(), kick.start_seconds), ("/defs/kick", 1.5));
    assert_eq!(onsets(&rendering.render_all().samples), vec![0, 25, 50, 75, 100, 125, 150, 175]);

    // one instance can be played on its own, in context
    let solo = d.render_node(&document, Some("/root/events/1/node")).unwrap();
    assert_eq!(solo.describe().start_seconds, 1.0);
}

#[test]
fn references_can_chain_and_any_value_can_be_one() {
    let d = decoder();
    let defs = json!({
        "decay": { "type": "linear", "points": [{ "time_seconds": 0, "gain": 1 }, { "time_seconds": 0.01, "gain": 0 }] },
        "plain": { "type": "sampler", "url": "click", "envelope": reference("decay") },
        "alias": reference("plain"),
    });
    let document = d.parse_value(&with_defs(defs, reference("alias"))).unwrap();
    assert_eq!(document.root.source, "/defs/plain");
    assert_eq!(document.root.reference.as_deref(), Some("#/defs/alias"));
    assert_eq!(d.render(&document).unwrap().render_all().samples, vec![1.0, 0.0]);
}

#[test]
fn bad_references_are_errors() {
    let d = decoder();
    let err = |defs: Value, root: Value| d.parse_value(&with_defs(defs, root)).err().unwrap();

    let e = err(json!({}), reference("nope"));
    assert_eq!((e.path.as_str(), e.message.as_str()), ("/root/$ref", "#/defs/nope doesn't exist"));

    let e = err(json!({ "a": reference("b"), "b": { "type": "sequencer", "events": [at(0.0, reference("a"))] } }), reference("a"));
    assert!(e.message.contains("refers to itself"), "{e}");

    let e = err(json!({}), json!({ "$ref": "#/root" }));
    assert!(e.message.contains("must point into this document's defs"), "{e}");

    let e = err(json!({ "k": sampler("click") }), json!({ "$ref": "#/defs/k", "gain": 2 }));
    assert_eq!(e.path, "/root/gain");

    // a mistake inside a definition is reported there, where it can be fixed
    let defs = json!({ "k": { "type": "sampler", "url": "click", "gian": 1 } });
    let e = err(defs, json!({ "type": "sequencer", "events": [at(0.0, sampler("click")), at(1.0, reference("k"))] }));
    assert_eq!(e.path, "/defs/k");
    assert!(e.message.contains("gian") && e.message.contains("/root/events/1/node"), "{e}");

    // exponential expansion is cut off
    let mut defs = serde_json::Map::new();
    defs.insert("p0".into(), sampler("click"));
    for i in 1..30 {
        let events: Vec<_> = (0..4).map(|_| at(0.0, reference(&format!("p{}", i - 1)))).collect();
        defs.insert(format!("p{i}"), json!({ "type": "sequencer", "events": events }));
    }
    assert!(err(Value::Object(defs), reference("p29")).message.contains("expands to more than"));
}

#[test]
fn meta_is_never_expanded() {
    let d = decoder();
    let root = json!({ "type": "sampler", "url": "click", "meta": { "schema": { "$ref": "#/elsewhere" } } });
    assert!(d.parse_value(&with_defs(json!({}), root)).is_ok());
}

struct Named(&'static str, &'static str);

impl Module for Named {
    fn type_name(&self) -> &'static str {
        self.0
    }
    fn version(&self) -> &'static str {
        self.1
    }
    fn parse(&self, node: &NodeRef, _: &ParseContext) -> Result<Box<dyn Node>> {
        Err(node.error("not for parsing"))
    }
}

#[test]
fn extension_types_are_reverse_dns_names() {
    let mut d = Decoder::new(RATE);
    for bad in ["theremin", "example.theremin", "org.Example.theremin", "org..theremin"] {
        assert!(d.register(Named(bad, "0.1")).is_err(), "{bad}");
    }
    assert!(d.register(Named("org.example.theremin", "1")).is_err(), "versions are major.minor");
    assert!(d.register(Named("org.example.theremin", "1.2")).is_ok());
}

#[test]
fn documents_can_declare_what_they_require() {
    let mut d = decoder();
    d.register(Named("org.example.theremin", "1.2")).unwrap();
    let requiring = |requires: Value| {
        d.parse_value(&json!({ "format": "cochlea-codec", "version": "0.2", "requires": requires, "root": sampler("click") }))
    };
    assert!(requiring(json!({ "org.example.theremin": "1.1", "sampler": "0.1" })).is_ok());
    let e = requiring(json!({ "org.example.theremin": "1.3" })).err().unwrap();
    assert_eq!(e.path, "/requires/org.example.theremin");
    assert!(e.message.contains("has 1.2"), "{e}");
    assert!(requiring(json!({ "org.example.theremin": "2.0" })).is_err());
    assert!(requiring(json!({ "org.example.cello": "0.1" })).err().unwrap().message.contains("no module"));
}

#[test]
fn versions_compare_as_numbers() {
    let d = decoder();
    let version = |v: &str| d.parse_value(&json!({ "format": "cochlea-codec", "version": v, "root": sampler("click") }));
    assert!(version("0.1").is_ok());
    assert!(version("0.2").is_ok());
    assert!(version("0.10").is_err());
    assert!(version("1.0").is_err());
}

// -- parts of resources -------------------------------------------------------

#[test]
fn asks_for_only_the_parts_of_resources_samplers_play() {
    let d = Decoder::new(RATE);
    let document = d
        .parse_value(&doc(json!({ "type": "sequencer", "events": [
            at(0.0, json!({ "type": "sampler", "url": "long", "start_seconds": 10, "duration_seconds": 1 })),
            // overlaps the first: merged
            at(1.0, json!({ "type": "sampler", "url": "long", "start_seconds": 10.5, "duration_seconds": 1 })),
            at(2.0, json!({ "type": "sampler", "url": "long", "start_seconds": 100, "duration_seconds": 0.5 })),
            // no duration: to the end; an impulse response: all of it
            at(3.0, json!({ "type": "sampler", "url": "other", "start_seconds": 2,
                            "convolve": { "url": "room", "mix": 0.5 } })),
        ] })))
        .unwrap();
    assert_eq!(
        d.resource_requests(&document),
        vec![
            ResourceRequest { uri: "long".into(), spans: vec![Span::new(10.0, Some(11.5)), Span::new(100.0, Some(100.5))] },
            ResourceRequest { uri: "other".into(), spans: vec![Span::new(2.0, None)] },
            ResourceRequest { uri: "room".into(), spans: vec![Span::WHOLE] },
        ]
    );
}

#[test]
fn renders_from_parts_of_resources() {
    let mut d = Decoder::new(RATE);
    let document = d
        .parse_value(&doc(json!({ "type": "sequencer", "events": [
            at(0.0, json!({ "type": "sampler", "url": "long", "start_seconds": 10, "duration_seconds": 0.2 })),
        ] })))
        .unwrap();
    // RATE is 100: 20 frames, from frame 1000 of an hour-long sound
    let ramp: Vec<f32> = (0..20).map(|i| i as f32).collect();
    d.provide_span("long", 10.0, Audio::new(RATE, ramp.clone()), Some(3600.0));
    assert!(d.resource_requests(&document).is_empty());
    assert_eq!(d.render(&document).unwrap().render_all().samples, ramp);

    // a part elsewhere doesn't help
    let mut d = Decoder::new(RATE);
    d.provide_span("long", 20.0, Audio::new(RATE, ramp.clone()), Some(3600.0));
    assert_eq!(d.missing_resources(&document), vec!["long"]);
    assert!(d.render(&document).err().unwrap().message.contains("resources not loaded: long"));
}

#[test]
fn clamps_parts_to_the_resource_length() {
    let mut d = Decoder::new(RATE);
    let render = |d: &Decoder, node: Value| d.render(&d.parse_value(&doc(node)).unwrap()).map(|mut r| r.render_all().samples);
    // the sound is 1.1 s long; the sampler asks for a second from 1.0
    d.provide_span("short", 1.0, Audio::new(RATE, vec![1.0; 10]), Some(1.1));
    let node = json!({ "type": "sampler", "url": "short", "start_seconds": 1.0, "duration_seconds": 1.0 });
    assert!(d.resource_requests(&d.parse_value(&doc(node.clone())).unwrap()).is_empty());
    assert_eq!(render(&d, node).unwrap().len(), 10);
    // and starting past the end is still an error, given the length
    let past = json!({ "type": "sampler", "url": "short", "start_seconds": 2.0, "duration_seconds": 0.1 });
    assert!(render(&d, past).err().unwrap().message.contains("past the end"));
}

#[test]
fn resamples_parts_at_their_offsets() {
    let mut d = Decoder::new(RATE);
    // half the output rate, a second of it, starting 5 s in: frame 500 at the output rate
    d.provide_span("x", 5.0, Audio::new(RATE / 2.0, vec![1.0; 50]), None);
    let document =
        d.parse_value(&doc(json!({ "type": "sampler", "url": "x", "start_seconds": 5.5, "duration_seconds": 0.4 }))).unwrap();
    assert!(d.resource_requests(&document).is_empty());
    let samples = d.render(&document).unwrap().render_all().samples;
    assert_eq!(samples.len(), 40);
    assert!(samples.iter().all(|s| *s == 1.0));
}

#[test]
fn needs_all_of_an_impulse_response() {
    let mut d = Decoder::new(RATE);
    d.provide("a", click());
    d.provide_span("room", 0.0, Audio::new(RATE, vec![1.0; 3]), None);
    let document = d
        .parse_value(&doc(json!({ "type": "sampler", "url": "a", "convolve": { "url": "room", "mix": 0.5 } })))
        .unwrap();
    // its length isn't known, so a part that starts at 0 might not be all of it
    assert_eq!(d.missing_resources(&document), vec!["room"]);
    d.provide("room", Audio::new(RATE, vec![1.0; 3]));
    assert!(d.render(&document).is_ok());
}

#[test]
fn merges_spans() {
    let s = |a: f64, b: Option<f64>| Span::new(a, b);
    assert_eq!(merge_spans(vec![s(5.0, Some(6.0)), s(0.0, Some(1.0)), s(1.0, Some(2.0))]), vec![s(0.0, Some(2.0)), s(5.0, Some(6.0))]);
    assert_eq!(merge_spans(vec![s(3.0, None), s(4.0, Some(9.0)), s(0.0, Some(1.0))]), vec![s(0.0, Some(1.0)), s(3.0, None)]);
}

/// Counts how often its sound is rendered: `{"type": "org.example.counted", "id": "a", "gain": 2}`
struct Counted(std::sync::Arc<std::sync::atomic::AtomicUsize>);

struct CountedNode {
    id: String,
    gain: f32,
    renders: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

impl Module for Counted {
    fn type_name(&self) -> &'static str {
        "org.example.counted"
    }
    fn version(&self) -> &'static str {
        "0.1"
    }
    fn parse(&self, node: &NodeRef, _: &ParseContext) -> Result<Box<dyn Node>> {
        let o = node.object()?;
        Ok(Box::new(CountedNode {
            id: o["id"].as_str().unwrap().into(),
            gain: o["gain"].as_f64().unwrap() as f32,
            renders: self.0.clone(),
        }))
    }
}

impl Node for CountedNode {
    fn build(&self, cx: &BuildContext) -> Result<Box<dyn Voice>> {
        let samples = cx.shared(self.id.clone(), || {
            self.renders.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(vec![1.0, 0.5])
        })?;
        Ok(Box::new(BufferVoice::shared(samples, 0, 2, self.gain)))
    }
}

#[test]
fn modules_share_buffers_between_uses() {
    let renders = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut d = Decoder::new(RATE);
    d.register(Counted(renders.clone())).unwrap();
    let atom = |id: &str, gain: f64| json!({ "type": "org.example.counted", "id": id, "gain": gain });
    let document = d
        .parse_value(&doc(json!({ "type": "sequencer", "events": [
            at(0.0, atom("a", 1.0)), at(0.1, atom("a", -2.0)), at(0.2, atom("b", 1.0)), at(0.3, atom("a", 0.5)) ] })))
        .unwrap();
    let samples = d.render(&document).unwrap().render_all().samples;
    assert_eq!(renders.load(std::sync::atomic::Ordering::SeqCst), 2, "a and b, once each");
    assert_eq!(&samples[..2], &[1.0, 0.5]);
    assert_eq!(&samples[10..12], &[-2.0, -1.0]);
    assert_eq!(&samples[30..32], &[0.5, 0.25]);
    // a new build renders afresh
    d.render(&document).unwrap();
    assert_eq!(renders.load(std::sync::atomic::Ordering::SeqCst), 4);
}

#[test]
fn processed_samplers_at_different_gains_sound_like_one_scaled() {
    let mut d = Decoder::new(RATE);
    d.provide("a", Audio::new(RATE, (0..20).map(|i| ((i * 7) % 5) as f32 - 2.0).collect()));
    d.provide("room", Audio::new(RATE, vec![1.0, 0.5, 0.25]));
    let atom = |gain: f64| {
        json!({ "type": "sampler", "url": "a", "start_seconds": 0.02, "duration_seconds": 0.1, "gain": gain,
                "envelope": { "points": [{ "time_seconds": 0, "gain": 1 }, { "time_seconds": 0.1, "gain": 0 }] },
                "filter": { "center_frequency": 20, "bandwidth": 10 },
                "convolve": { "url": "room", "mix": 0.5 } })
    };
    let render = |root: Value| d.render(&d.parse_value(&doc(root)).unwrap()).unwrap().render_all().samples;
    let one = render(atom(1.0));
    let many = render(json!({ "type": "sequencer", "events": [at(0.0, atom(0.5)), at(1.0, atom(-3.0))] }));
    for (i, s) in one.iter().enumerate() {
        assert!((many[i] - 0.5 * s).abs() < 1e-6 && (many[100 + i] + 3.0 * s).abs() < 1e-6, "frame {i}");
    }
}

/// A recurrent system, nothing like a physical model. It runs at its own
/// (control) rate, `h = tanh(recurrence * h + input)` once every 4 frames, and
/// reads a wavetable from a resource: `out = h * table[frame % len]`. Events
/// either hold an input for a while or reset the state.
struct Recurrent;

struct RecurrentConfig {
    recurrence: f32,
    table: String,
}

enum RecurrentEvent {
    Input { value: f32, steps: usize },
    Reset,
}

struct RecurrentState {
    recurrence: f32,
    table: std::sync::Arc<Audio>,
    h: f32,
    input: f32,
    steps: usize,
    frame: usize,
}

impl Instrument for Recurrent {
    type Config = RecurrentConfig;
    type Event = RecurrentEvent;
    type State = RecurrentState;

    fn type_name(&self) -> &'static str {
        "org.example.recurrent"
    }
    fn version(&self) -> &'static str {
        "0.1"
    }
    fn parse(&self, instance: &NodeRef) -> Result<RecurrentConfig> {
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Params {
            recurrence: f32,
            table: String,
        }
        let p: Params = instance.params()?;
        Ok(RecurrentConfig { recurrence: p.recurrence, table: p.table })
    }
    fn parse_event(&self, _: &RecurrentConfig, event: &NodeRef) -> Result<RecurrentEvent> {
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Input {
            value: f32,
            steps: usize,
        }
        match event_type(event)? {
            "input" => event.params().map(|i: Input| RecurrentEvent::Input { value: i.value, steps: i.steps }),
            "reset" => Ok(RecurrentEvent::Reset),
            t => Err(event.error(format!("unknown event \"{t}\""))),
        }
    }
    fn duration_seconds(&self, _: &RecurrentConfig, event: &RecurrentEvent) -> f64 {
        match event {
            RecurrentEvent::Input { .. } => 0.4,
            RecurrentEvent::Reset => 0.0,
        }
    }
    fn resource_spans(&self, config: &RecurrentConfig) -> Vec<(String, Span)> {
        vec![(config.table.clone(), Span::WHOLE)]
    }
    fn build(&self, config: &RecurrentConfig, cx: &InstanceContext) -> std::result::Result<RecurrentState, String> {
        if config.recurrence.abs() > 10.0 {
            return Err("too recurrent".into());
        }
        let table = cx.audio(&config.table)?;
        Ok(RecurrentState { recurrence: config.recurrence, table, h: 0.0, input: 0.0, steps: 0, frame: 0 })
    }
}

impl InstrumentState for RecurrentState {
    type Event = RecurrentEvent;
    fn apply(&mut self, event: &RecurrentEvent) {
        match event {
            RecurrentEvent::Input { value, steps } => (self.input, self.steps) = (*value, *steps),
            RecurrentEvent::Reset => (self.h, self.steps) = (0.0, 0),
        }
    }
    fn render(&mut self, out: &mut [f32]) {
        for o in out {
            if self.frame % 4 == 0 {
                let input = if self.steps > 0 { self.input } else { 0.0 };
                self.steps = self.steps.saturating_sub(1);
                self.h = (self.recurrence * self.h + input).tanh();
            }
            *o += self.h * self.table.samples[self.frame % self.table.samples.len()];
            self.frame += 1;
        }
    }
}

fn recurrent_decoder() -> Decoder {
    let mut d = decoder();
    d.register_instrument(Recurrent).unwrap();
    d.provide("table", Audio::new(RATE, vec![1.0]));
    d
}

fn recurrent_doc(root: Value) -> Value {
    let a = json!({ "type": "org.example.recurrent", "recurrence": 0.9, "table": "table" });
    json!({ "format": "cochlea-codec", "version": "0.3", "requires": { "org.example.recurrent": "0.1" },
            "defs": { "a": a, "hit": excite("one", input(1.0)),
                      "pattern": { "type": "sequencer", "events": [at(0.0, json!({ "$ref": "#/defs/hit" }))] } },
            "instances": { "one": { "$ref": "#/defs/a" }, "two": { "$ref": "#/defs/a" } },
            "root": root })
}

fn excite(instance: &str, event: Value) -> Value {
    json!({ "type": "excite", "instance": instance, "event": event })
}

fn input(value: f64) -> Value {
    json!({ "type": "input", "value": value, "steps": 1 })
}

fn render_recurrent(root: Value) -> Vec<f32> {
    let d = recurrent_decoder();
    let document = d.parse_value(&recurrent_doc(root)).unwrap();
    d.render(&document).unwrap().render_all().samples
}

#[test]
fn events_reach_an_instance_in_whatever_state_the_last_left_it() {
    let (h1, h2) = (1f32.tanh(), |h: f32, x: f32| (0.9 * h + x).tanh());
    // the same instance, hit again while it's still going: not the sum of two hits
    let s = render_recurrent(json!({ "type": "sequencer", "events": [
        at(0.0, excite("one", input(1.0))), at(0.04, excite("one", input(1.0))) ] }));
    assert_eq!((s[0], s[4]), (h1, h2(h1, 1.0)));
    assert_eq!(s.len(), 44, "each event's duration counts from when it plays");
    // two instances of the same definition don't share state
    let s = render_recurrent(json!({ "type": "sequencer", "events": [
        at(0.0, excite("one", input(1.0))), at(0.04, excite("two", input(1.0))) ] }));
    assert_eq!(s[4], h2(h1, 0.0) + h1);
}

#[test]
fn every_use_of_a_pattern_plays_the_same_instance_in_nested_time() {
    let pattern = json!({ "$ref": "#/defs/pattern" });
    let s = render_recurrent(json!({ "type": "sequencer", "speed": 2, "events": [at(0.0, pattern.clone()), at(0.16, pattern)] }));
    let mut h = 1f32.tanh();
    h = (0.9 * h).tanh();
    h = (0.9 * h + 1.0).tanh();
    assert_eq!(s[8], h, "the second use, at 0.16 s / 2, finds it as the first left it");
}

#[test]
fn simultaneous_events_apply_in_document_order() {
    let hit_reset = render_recurrent(json!({ "type": "sequencer", "events": [
        at(0.0, excite("one", input(1.0))), at(0.0, excite("one", json!({ "type": "reset" }))) ] }));
    let reset_hit = render_recurrent(json!({ "type": "sequencer", "events": [
        at(0.0, excite("one", json!({ "type": "reset" }))), at(0.0, excite("one", input(1.0))) ] }));
    assert_eq!((hit_reset[0], reset_hit[0]), (0.0, 1f32.tanh()));
}

#[test]
fn instances_render_the_same_in_any_block_size_and_after_seeking() {
    let d = recurrent_decoder();
    let document = d
        .parse_value(&recurrent_doc(json!({ "type": "sequencer", "events": [
            at(0.0, excite("one", input(1.0))), at(0.05, sampler("click")), at(0.13, excite("one", input(-2.0))) ] })))
        .unwrap();
    let whole = d.render(&document).unwrap().render_all().samples;
    let mut rendering = d.render(&document).unwrap();
    let mut blocks = Vec::new();
    while rendering.remaining() > 0 {
        let mut block = [0.0; 7];
        let n = rendering.render(&mut block);
        blocks.extend_from_slice(&block[..n]);
    }
    assert_eq!(blocks, whole);
    let mut rendering = d.render(&document).unwrap();
    rendering.seek(20);
    assert_eq!(rendering.render_all().samples, &whole[20..]);
}

#[test]
fn a_solo_event_plays_from_rest() {
    let d = recurrent_decoder();
    let document = d
        .parse_value(&recurrent_doc(json!({ "type": "sequencer", "events": [
            at(0.0, excite("one", input(1.0))), at(0.04, excite("one", input(1.0))) ] })))
        .unwrap();
    let mut solo = d.render_node(&document, Some("/root/events/1/node")).unwrap();
    assert_eq!(solo.describe().start_seconds, 0.04);
    let samples = solo.render_all().samples;
    assert_eq!((samples.len(), samples[0]), (40, 1f32.tanh()));
}

#[test]
fn instances_load_resources_only_if_played() {
    let mut d = Decoder::new(RATE);
    d.register_instrument(Recurrent).unwrap();
    let silent = d.parse_value(&recurrent_doc(json!({ "type": "sequencer" }))).unwrap();
    assert!(silent.resources().is_empty());
    let played = d.parse_value(&recurrent_doc(excite("one", input(1.0)))).unwrap();
    assert_eq!(played.resources(), vec!["table"]);
    assert!(d.render(&played).err().unwrap().message.contains("resources not loaded: table"));
}

#[test]
fn instance_errors_point_at_the_problem() {
    let d = recurrent_decoder();
    let err = |v: Value| d.parse_value(&v).err().unwrap();
    let e = err(recurrent_doc(excite("three", input(1.0))));
    assert_eq!(e.path, "/root");
    assert!(e.message.contains("no instance named \"three\"") && e.message.contains("\"one\", \"two\""), "{e}");
    let e = err(recurrent_doc(excite("one", json!({ "type": "input", "value": 1, "stpes": 1 }))));
    assert_eq!(e.path, "/root/event");
    let e = err(recurrent_doc(json!({ "type": "org.example.recurrent" })));
    assert!(e.message.contains("is an instrument, not a node"), "{e}");

    let with = |instance: Value| {
        json!({ "format": "cochlea-codec", "version": "0.3", "defs": { "a": instance },
                "instances": { "x": { "$ref": "#/defs/a" } }, "root": excite("x", input(1.0)) })
    };
    assert!(err(with(json!({ "type": "sampler", "url": "click" }))).message.contains("isn't an instrument"));
    assert!(err(with(json!({ "type": "org.example.nope" }))).message.contains("unknown instrument"));
    let e = err(with(json!({ "type": "org.example.recurrent", "recurrence": 1, "tabel": "table" })));
    assert_eq!(e.path, "/defs/a", "an error in a definition points there");
    // what only the sample rate (or resources) can tell is an error when it's built
    let document = d.parse_value(&with(json!({ "type": "org.example.recurrent", "recurrence": 11, "table": "table" }))).unwrap();
    assert_eq!(d.render(&document).err().unwrap().path, "/instances/x");
}

#[test]
fn instruments_and_modules_share_one_namespace() {
    let mut d = recurrent_decoder();
    assert!(d.register_instrument(Recurrent).err().unwrap().message.contains("already registered"));
    assert!(d.modules().iter().any(|m| m.type_name == "org.example.recurrent"));
}
