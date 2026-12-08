import type { ComponentType } from 'react';
import { Link } from 'react-router';
import { ArcsField, CubesField, DotsField } from '../Print';

/**
 * Experiments that aren't part of the annotation app proper. Each lab either
 * has its own route under /labs or is hosted elsewhere (a full URL); add new
 * ones here.
 */
const LABS: ({ title: string; description: string; Field: ComponentType } & ({ path: string } | { url: string }))[] = [
    {
        path: '/labs/codec',
        title: 'Codec lab',
        Field: ArcsField,
        description:
            'An experimental audio codec whose encoded form is a JSON tree of parameters for a pluggable decoder ' +
            '(a sampler, a sequencer, and gammatone and spring-mass extensions), decoded by Rust compiled to WebAssembly. ' +
            'Explore example documents, set the tree depth, and play any node in context.',
    },
    {
        url: 'https://blog.cochlea.xyz/string',
        title: 'String simulation',
        Field: DotsField,
        description: 'TODO',
    },
    {
        url: 'https://blog.cochlea.xyz/dho-synth',
        title: 'Stacked DHO synth',
        Field: CubesField,
        description: 'TODO',
    },
];

export const LabsPage = () => (
    <>
        <h1>Labs</h1>
        <p className="muted">Experiments, related to the annotation app but not part of it (yet).</p>
        <ul className="labs">
            {LABS.map((lab, i) => (
                <li key={lab.title} className="print">
                    <div className="series">
                        <span>Labs</span>
                        <span>{String(i + 1).padStart(2, '0')} / {String(LABS.length).padStart(2, '0')}</span>
                    </div>
                    <h2>
                        {'url' in lab ? <a href={lab.url}>{lab.title}</a> : <Link to={lab.path}>{lab.title}</Link>}
                    </h2>
                    <lab.Field />
                    <p>{lab.description}</p>
                </li>
            ))}
        </ul>
    </>
);
