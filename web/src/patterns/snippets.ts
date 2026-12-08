/** Starting points for the code pane. Those that name a sound are for the drums example. */
export const SNIPPETS: Record<string, string> = {
    'Highlight the snare': `// Runs on every node, at every depth. Ctrl/⌘ + Enter to run.
doc.select((n) => n.def === 'snare').highlight();
`,
    'Remove the snare': `doc.select((n) => n.def === 'snare').remove();
`,
    'Stutter everything': `doc.leaves().stutter({ times: 3, gap: 0.0625, decay: 0.6 });
`,
    'Stutter the last beat of each bar': `doc.select((n) => n.label === 'beat 4')
    .each((beat) => beat.select((n) => n.isLeaf).stutter({ times: 4, gap: 0.0625 }).highlight());
`,
    'Swap kick and snare': `const kicks = doc.select((n) => n.def === 'kick');
const snares = doc.select((n) => n.def === 'snare');
kicks.replace(doc.def('snare')).highlight();
snares.replace(doc.def('kick')).highlight();
`,
    'Drop sounds at random': `const dropped = doc.leaves().filter(() => Math.random() < 0.3);
console.log('dropped', dropped.length, 'of', doc.leaves().length);
dropped.remove();
`,
};
