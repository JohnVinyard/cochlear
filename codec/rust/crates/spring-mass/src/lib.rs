//! `org.cochlea.spring-mass`: masses joined by springs, simulated one step per
//! sample. An example instrument, and the template for writing one.
//!
//! ```json
//! { "instances": { "string": {
//!     "type": "org.cochlea.spring-mass", "unit_frequency": 440, "decay_seconds": 2,
//!     "masses": [{ "fixed": true }, {}, { "weight": 2 }, { "fixed": true }],
//!     "springs": [{ "between": [0, 1] }, { "between": [1, 2], "stiffness": 1.5 }, { "between": [2, 3] }] } },
//!   "root": { "type": "excite", "instance": "string", "event": { "type": "strike", "mass": 1 } } }
//! ```
//!
//! See `codec/SPEC.md` for the parameters and events.
//!
//! The model is the one in `web-components/components/physical.ts`. Each
//! spring pulls its masses back toward their original *offset* from one
//! another, so the force between masses i and j is `k (u_j - u_i)`, where u is
//! displacement from rest. That makes the axes of movement independent, and
//! only one of them is heard, so only one is simulated: the mesh can be any
//! shape, but each mass moves along a line (like a drumhead, up and down).
//!
//! The system is linear, so strikes add up: striking a ringing mesh sounds
//! like the sum of both strikes. `damp` is what depends on its state.
//!
//! # Units
//!
//! `unit_frequency` f is what a mass of weight 1 on a spring of stiffness 1
//! would sound at, so with ω = 2πf / sample rate, a mass's acceleration per
//! sample is `ω² · stiffness · (u_j - u_i) / weight`. A mode of the mesh whose
//! eigenvalue is λ (of its stiffness matrix, each row divided by that mass's
//! weight) sounds at about `f √λ`: precisely, `2 sin(ω_mode / 2) = ω √λ`,
//! which sharpens modes slightly as they approach the Nyquist frequency. It's
//! stable while `ω² λ < 4` for every mode.

use std::f64::consts::PI;

use cochlea_codec::{event_type, InstanceContext, Instrument, InstrumentState, NodeRef, Result};
use serde::Deserialize;

pub struct SpringMass;

/// Below this, a mesh has stopped. It's far below what 32-bit output can hold
/// next to anything audible, and saves simulating silence.
const AT_REST: f64 = 1e-12;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    unit_frequency: f64,
    decay_seconds: f64,
    #[serde(default = "one")]
    gain: f64,
    masses: Vec<Mass>,
    springs: Vec<Spring>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Mass {
    #[serde(default)]
    fixed: bool,
    #[serde(default = "one")]
    weight: f64,
    #[serde(default = "one")]
    output: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Spring {
    between: [usize; 2],
    #[serde(default = "one")]
    stiffness: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Strike {
    mass: usize,
    #[serde(default = "one")]
    force: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Damp {
    decay_seconds: f64,
    duration_seconds: f64,
}

fn one() -> f64 {
    1.0
}

fn positive(x: f64) -> bool {
    x.is_finite() && x > 0.0
}

/// A validated mesh
pub struct Config {
    params: Params,
}

pub enum Event {
    /// An instant push: adds `impulse` to a mass's velocity, in units of ω
    Strike { mass: usize, impulse: f64 },
    /// Makes the whole mesh decay faster, for a while
    Damp { decay_seconds: f64, duration_seconds: f64 },
}

impl Instrument for SpringMass {
    type Config = Config;
    type Event = Event;
    type State = Mesh;

    fn type_name(&self) -> &'static str {
        "org.cochlea.spring-mass"
    }

    fn version(&self) -> &'static str {
        "0.1"
    }

    // 1. parse and validate the instance's JSON
    fn parse(&self, instance: &NodeRef) -> Result<Config> {
        let params: Params = instance.params()?;
        let Params { unit_frequency, decay_seconds, gain, masses, springs } = &params;
        if !positive(*unit_frequency) || !positive(*decay_seconds) {
            return Err(instance.error("unit_frequency and decay_seconds must be > 0"));
        }
        if !gain.is_finite() {
            return Err(instance.error("gain must be a number"));
        }
        let at = |kind: &str, i: usize, message: String| {
            cochlea_codec::Error::new(instance.pointer(&format!("{kind}/{i}")), message)
        };
        for (i, m) in masses.iter().enumerate() {
            if !positive(m.weight) || !m.output.is_finite() {
                return Err(at("masses", i, "weight must be > 0, and output a number".into()));
            }
        }
        for (i, s) in springs.iter().enumerate() {
            let [a, b] = s.between;
            if a >= masses.len() || b >= masses.len() {
                return Err(at("springs", i, format!("between must be two of the {} masses, counting from 0", masses.len())));
            }
            if a == b {
                return Err(at("springs", i, "a spring joins two different masses".into()));
            }
            if !positive(s.stiffness) {
                return Err(at("springs", i, "stiffness must be > 0".into()));
            }
        }
        if let Some(i) = first_loose(masses, springs) {
            return Err(at("masses", i, "isn't held by anything: springs must connect every mass, maybe via others, to a fixed one".into()));
        }
        Ok(Config { params })
    }

    // 2. parse an event, which may depend on the instance's configuration
    fn parse_event(&self, config: &Config, event: &NodeRef) -> Result<Event> {
        match event_type(event)? {
            "strike" => {
                let strike: Strike = event.params()?;
                match config.params.masses.get(strike.mass) {
                    None => Err(event.error(format!("there's no mass {}: this mesh has {}", strike.mass, config.params.masses.len()))),
                    Some(m) if m.fixed => Err(event.error(format!("mass {} is fixed, so striking it does nothing", strike.mass))),
                    Some(_) if !strike.force.is_finite() => Err(event.error("force must be a number")),
                    Some(m) => Ok(Event::Strike { mass: strike.mass, impulse: strike.force / m.weight }),
                }
            }
            "damp" => {
                let Damp { decay_seconds, duration_seconds } = event.params()?;
                if !positive(decay_seconds) || !positive(duration_seconds) {
                    return Err(event.error("decay_seconds and duration_seconds must be > 0"));
                }
                Ok(Event::Damp { decay_seconds, duration_seconds })
            }
            other => Err(event.error(format!("unknown event \"{other}\"; a spring-mass instance takes strike and damp"))),
        }
    }

    // 3. how long it could be heard for
    fn duration_seconds(&self, config: &Config, event: &Event) -> f64 {
        match event {
            Event::Strike { .. } => config.params.decay_seconds,
            Event::Damp { duration_seconds, .. } => *duration_seconds,
        }
    }

    // 4. an instance at rest, ready to play. What depends on the sample rate is checked here.
    fn build(&self, config: &Config, cx: &InstanceContext) -> std::result::Result<Mesh, String> {
        let Params { unit_frequency, decay_seconds, gain, masses, springs } = &config.params;
        let sample_rate = cx.sample_rate();
        let omega = 2.0 * PI * unit_frequency / sample_rate;
        let largest = eigenvalue_bound(masses, springs);
        if omega * omega * largest >= 4.0 {
            return Err(format!(
                "this mesh is too stiff to simulate at {sample_rate} Hz: unit_frequency must be below {:.1} Hz",
                sample_rate / (PI * largest.sqrt())
            ));
        }

        // Fixed masses never move, so they aren't simulated, and a spring to
        // one only pulls its other mass back to rest
        let mut index = vec![None; masses.len()];
        let mut free = Vec::new();
        for (i, m) in masses.iter().enumerate().filter(|(_, m)| !m.fixed) {
            index[i] = Some(free.len());
            free.push(m);
        }
        let mut links = Vec::new();
        let mut ground = vec![0.0; free.len()];
        for s in springs {
            let k = omega * omega * s.stiffness;
            match (index[s.between[0]], index[s.between[1]]) {
                (Some(a), Some(b)) => links.push(Link { a, b, k }),
                (Some(i), None) | (None, Some(i)) => ground[i] += k,
                (None, None) => {}
            }
        }
        Ok(Mesh {
            sample_rate,
            omega,
            links,
            outputs: free.iter().enumerate().filter(|(_, m)| m.output != 0.0).map(|(i, m)| (i, m.output * gain)).collect(),
            masses: free.iter().zip(ground).map(|(m, ground)| FreeMass { u: 0.0, v: 0.0, force: 0.0, ground, inverse_weight: 1.0 / m.weight }).collect(),
            index,
            decay: decay_per_frame(*decay_seconds, sample_rate),
            damps: Vec::new(),
            position: 0,
            at_rest: true,
        })
    }
}

/// The first free mass with no path of springs to a fixed one, if any
fn first_loose(masses: &[Mass], springs: &[Spring]) -> Option<usize> {
    let mut neighbours = vec![Vec::new(); masses.len()];
    for s in springs {
        let [a, b] = s.between;
        neighbours[a].push(b);
        neighbours[b].push(a);
    }
    let mut held: Vec<bool> = masses.iter().map(|m| m.fixed).collect();
    let mut queue: Vec<usize> = (0..masses.len()).filter(|&i| held[i]).collect();
    while let Some(i) = queue.pop() {
        for &j in &neighbours[i] {
            if !held[j] {
                held[j] = true;
                queue.push(j);
            }
        }
    }
    held.iter().position(|h| !h)
}

/// An upper bound (Gershgorin's) on the mesh's largest eigenvalue: for each
/// free mass, the stiffness of every spring on it, plus that of its springs to
/// other free masses, divided by its weight
fn eigenvalue_bound(masses: &[Mass], springs: &[Spring]) -> f64 {
    let mut rows = vec![0.0; masses.len()];
    for s in springs {
        let [a, b] = s.between;
        rows[a] += if masses[b].fixed { s.stiffness } else { 2.0 * s.stiffness };
        rows[b] += if masses[a].fixed { s.stiffness } else { 2.0 * s.stiffness };
    }
    masses.iter().zip(rows).filter(|(m, _)| !m.fixed).map(|(m, row)| row / m.weight).fold(0.0, f64::max)
}

/// What to multiply by each frame, to fall by 60 dB in `seconds`
fn decay_per_frame(seconds: f64, sample_rate: f64) -> f64 {
    10f64.powf(-3.0 / (seconds * sample_rate))
}

struct FreeMass {
    /// Displacement from rest
    u: f64,
    /// Velocity, per frame
    v: f64,
    force: f64,
    /// Stiffness of its springs to fixed masses
    ground: f64,
    inverse_weight: f64,
}

/// A spring between two free masses
struct Link {
    a: usize,
    b: usize,
    k: f64,
}

/// A playing mesh
pub struct Mesh {
    sample_rate: f64,
    omega: f64,
    /// The free masses
    masses: Vec<FreeMass>,
    links: Vec<Link>,
    /// Which free masses are heard, and how much
    outputs: Vec<(usize, f64)>,
    /// Each of the document's masses' index in `masses`, unless it's fixed
    index: Vec<Option<usize>>,
    decay: f64,
    /// Dampings in progress: the frame each ends at, and its decay per frame
    damps: Vec<(u64, f64)>,
    position: u64,
    at_rest: bool,
}

impl InstrumentState for Mesh {
    type Event = Event;

    // 5. what an event does to the state
    fn apply(&mut self, event: &Event) {
        match *event {
            Event::Strike { mass, impulse } => {
                if let Some(i) = self.index[mass] {
                    self.masses[i].v += impulse * self.omega;
                    self.at_rest = false;
                }
            }
            Event::Damp { decay_seconds, duration_seconds } => {
                let frames = (duration_seconds * self.sample_rate).round() as u64;
                self.damps.push((self.position.saturating_add(frames), decay_per_frame(decay_seconds, self.sample_rate)));
            }
        }
    }

    // 6. how the state becomes sound
    fn render(&mut self, mut out: &mut [f32]) {
        while !out.is_empty() {
            // the decay is constant until the next damping ends; the fastest wins
            let position = self.position;
            self.damps.retain(|(end, _)| *end > position);
            let decay = self.damps.iter().fold(self.decay, |d, (_, other)| d.min(*other));
            let until = self.damps.iter().map(|(end, _)| end - position).min().unwrap_or(u64::MAX);
            let n = until.min(out.len() as u64) as usize;
            let (now, later) = out.split_at_mut(n);
            if !self.at_rest {
                self.simulate(now, decay);
            }
            self.position += n as u64;
            out = later;
        }
    }
}

impl Mesh {
    fn simulate(&mut self, out: &mut [f32], decay: f64) {
        let masses = &mut self.masses[..];
        for o in out {
            for l in &self.links {
                let force = l.k * (masses[l.b].u - masses[l.a].u);
                masses[l.a].force += force;
                masses[l.b].force -= force;
            }
            for m in masses.iter_mut() {
                // velocity, then position with the new velocity (which is what keeps it stable)
                let v = m.v + (m.force - m.ground * m.u) * m.inverse_weight;
                // both decay, so every mode decays at the same rate, at any pitch
                m.u = (m.u + v) * decay;
                m.v = v * decay;
                m.force = 0.0;
            }
            *o += self.outputs.iter().map(|&(i, gain)| masses[i].u * gain).sum::<f64>() as f32;
        }
        if masses.iter().all(|m| m.u.abs() < AT_REST && m.v.abs() < AT_REST) {
            masses.iter_mut().for_each(|m| (m.u, m.v) = (0.0, 0.0));
            self.at_rest = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use cochlea_codec::{Decoder, Error};
    use serde_json::{json, Value};

    use super::*;

    const RATE: f64 = 16000.0;

    fn single(unit_frequency: f64, decay_seconds: f64) -> Value {
        json!({ "type": "org.cochlea.spring-mass", "unit_frequency": unit_frequency, "decay_seconds": decay_seconds,
                "masses": [{ "fixed": true }, {}], "springs": [{ "between": [0, 1] }] })
    }

    /// `free` masses between two fixed ones, whose lowest mode is at `hz`
    fn string(free: usize, hz: f64, decay_seconds: f64) -> Value {
        let masses: Vec<_> = (0..free + 2).map(|i| json!({ "fixed": i == 0 || i == free + 1, "output": if i == 2 { 1 } else { 0 } })).collect();
        let springs: Vec<_> = (0..=free).map(|i| json!({ "between": [i, i + 1] })).collect();
        let unit = hz / (2.0 * (PI / (2.0 * (free as f64 + 1.0))).sin());
        json!({ "type": "org.cochlea.spring-mass", "unit_frequency": unit, "decay_seconds": decay_seconds, "masses": masses, "springs": springs })
    }

    fn strike(mass: usize, force: f64) -> Value {
        json!({ "type": "strike", "mass": mass, "force": force })
    }

    fn render_at(rate: f64, instance: &Value, events: &[(f64, Value)]) -> std::result::Result<Vec<f32>, Error> {
        let mut d = Decoder::new(rate);
        d.register_instrument(SpringMass)?;
        let events: Vec<_> = events
            .iter()
            .map(|(t, e)| json!({ "time_seconds": t, "node": { "type": "excite", "instance": "x", "event": e } }))
            .collect();
        let doc = d.parse_value(&json!({
            "format": "cochlea-codec", "version": "0.3", "instances": { "x": instance },
            "root": { "type": "sequencer", "events": events } }))?;
        Ok(d.render(&doc)?.render_all().samples)
    }

    fn render(instance: &Value, events: &[(f64, Value)]) -> Vec<f32> {
        render_at(RATE, instance, events).unwrap()
    }

    fn peak(samples: &[f32]) -> f32 {
        samples.iter().fold(0.0, |m, s| m.max(s.abs()))
    }

    /// How strong a frequency is
    fn magnitude(samples: &[f32], rate: f64, hz: f64) -> f64 {
        let (mut re, mut im) = (0.0, 0.0);
        for (i, s) in samples.iter().enumerate() {
            let phase = 2.0 * PI * hz * i as f64 / rate;
            re += *s as f64 * phase.cos();
            im += *s as f64 * phase.sin();
        }
        re.hypot(im) / samples.len() as f64
    }

    /// The strongest frequency within 5% of `hz`
    fn pitch_near(samples: &[f32], rate: f64, hz: f64) -> f64 {
        (-100..=100)
            .map(|i| hz * (1.0 + i as f64 * 0.0005))
            .max_by(|a, b| magnitude(samples, rate, *a).total_cmp(&magnitude(samples, rate, *b)))
            .unwrap()
    }

    #[test]
    fn pitch_level_and_decay_are_the_same_at_any_sample_rate() {
        for rate in [16000.0, 44100.0, 96000.0] {
            let s = render_at(rate, &single(200.0, 1.0), &[(0.0, strike(1, 0.5))]).unwrap();
            assert_eq!(s.len(), rate as usize, "it lasts until it has decayed");
            let pitch = pitch_near(&s, rate, 200.0);
            assert!((pitch - 200.0).abs() < 0.3, "{pitch} Hz at {rate}");
            assert!((peak(&s) - 0.5).abs() < 0.01, "peak {} at {rate}", peak(&s));
            let tenth = (rate / 10.0) as usize;
            let fall = peak(&s[8 * tenth..9 * tenth]) / peak(&s[3 * tenth..4 * tenth]);
            assert!((fall as f64 / 10f64.powf(-1.5) - 1.0).abs() < 0.02, "30 dB in half a second: {fall} at {rate}");
        }
    }

    #[test]
    fn a_string_sounds_at_its_lowest_mode() {
        for rate in [22050.0, 48000.0] {
            let s = render_at(rate, &string(32, 110.0, 2.0), &[(0.0, strike(8, 1.0))]).unwrap();
            let pitch = pitch_near(&s, rate, 110.0);
            assert!((pitch - 110.0).abs() < 0.2, "{pitch} Hz at {rate}");
        }
    }

    /// The mesh is linear, so striking it while it rings adds to what's there
    #[test]
    fn strikes_superpose() {
        let x = string(16, 150.0, 0.5);
        let (a, b) = (strike(4, 1.0), strike(11, -0.7));
        let both = render(&x, &[(0.0, a.clone()), (0.1, b.clone())]);
        let (first, second) = (render(&x, &[(0.0, a)]), render(&x, &[(0.0, b)]));
        for i in 0..first.len() {
            let expected = first[i] + if i >= 1600 { second[i - 1600] } else { 0.0 };
            assert!((both[i] - expected).abs() < 1e-5, "frame {i}: {} {expected}", both[i]);
        }
    }

    #[test]
    fn damping_stops_what_is_ringing_and_then_lets_go() {
        let x = string(16, 150.0, 4.0);
        let damp = json!({ "type": "damp", "decay_seconds": 0.05, "duration_seconds": 0.05 });
        let free = render(&x, &[(0.0, strike(4, 1.0))]);
        let damped = render(&x, &[(0.0, strike(4, 1.0)), (0.5, damp), (1.0, strike(4, 1.0))]);
        assert_eq!(&damped[..8000], &free[..8000]);
        // 60 dB, less what it would have lost anyway
        let fall = peak(&damped[8800..10400]) / peak(&free[8800..10400]);
        assert!((0.9e-3..1.2e-3).contains(&fall), "{fall}");
        // struck afterwards, it rings as it did at first
        let (again, first) = (peak(&damped[17000..20000]), peak(&free[1000..4000]));
        assert!((again / first - 1.0).abs() < 0.01, "{again} {first}");
    }

    #[test]
    fn the_fastest_of_overlapping_dampings_wins() {
        let damp = |decay: f64, duration: f64| json!({ "type": "damp", "decay_seconds": decay, "duration_seconds": duration });
        let hit = (0.0, strike(1, 1.0));
        let x = single(200.0, 1.0);
        let one = render(&x, &[hit.clone(), (0.1, damp(0.1, 0.1))]);
        // neither a slower one, nor one slower than the mesh itself, changes anything
        assert_eq!(one, render(&x, &[hit, (0.1, damp(0.1, 0.1)), (0.1, damp(0.3, 0.1)), (0.1, damp(9.0, 0.5))]));
    }

    #[test]
    fn heavier_masses_sound_lower_and_stiffer_springs_higher() {
        let mut x = single(200.0, 1.0);
        x["masses"][1]["weight"] = json!(4);
        assert!((pitch_near(&render(&x, &[(0.0, strike(1, 1.0))]), RATE, 100.0) - 100.0).abs() < 0.2);
        x["springs"][0]["stiffness"] = json!(16);
        assert!((pitch_near(&render(&x, &[(0.0, strike(1, 1.0))]), RATE, 400.0) - 400.0).abs() < 0.5);
    }

    #[test]
    fn stays_stable_up_to_the_limit_and_refuses_to_go_past_it() {
        let mut x = string(8, 100.0, 100.0);
        let limit = RATE / (2.0 * PI);
        x["unit_frequency"] = json!(limit * 0.999);
        let s = render(&x, &[(0.0, strike(1, 1.0))]);
        assert!(peak(&s) < 2.0, "{}", peak(&s));
        x["unit_frequency"] = json!(limit * 1.001);
        let e = render_at(RATE, &x, &[(0.0, strike(1, 1.0))]).unwrap_err();
        assert_eq!(e.path, "/instances/x");
        assert!(e.message.contains(&format!("below {limit:.1} Hz")), "{e}");
    }

    #[test]
    fn validates() {
        let hit = [(0.0, strike(1, 1.0))];
        let err = |edit: &dyn Fn(&mut Value)| {
            let mut x = single(200.0, 1.0);
            edit(&mut x);
            render_at(RATE, &x, &hit).unwrap_err()
        };
        assert!(err(&|x| x["unit_frequency"] = json!(0)).message.contains("unit_frequency"));
        assert!(err(&|x| x["tension"] = json!(1)).message.contains("unknown field `tension`"));
        assert_eq!(err(&|x| x["masses"][1]["weight"] = json!(0)).path, "/instances/x/masses/1");
        assert_eq!(err(&|x| x["springs"][0]["between"] = json!([0, 2])).path, "/instances/x/springs/0");
        assert_eq!(err(&|x| x["springs"][0]["between"] = json!([1, 1])).path, "/instances/x/springs/0");
        let loose = err(&|x| x["masses"] = json!([{ "fixed": true }, {}, {}]));
        assert_eq!(loose.path, "/instances/x/masses/2");
        assert!(loose.message.contains("isn't held"), "{loose}");

        let event_err = |event: Value| render_at(RATE, &single(200.0, 1.0), &[(0.0, event)]).unwrap_err();
        assert!(event_err(strike(0, 1.0)).message.contains("fixed"));
        assert!(event_err(strike(2, 1.0)).message.contains("no mass 2"));
        assert!(event_err(json!({ "type": "bow" })).message.contains("strike and damp"));
        assert_eq!(event_err(json!({ "type": "bow" })).path, "/root/events/0/node/event");
    }
}
