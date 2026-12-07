/**
 * Pattern fields for prints (styles/prints.css): each is one repeated shape in
 * two or three palette colours. Decorative, so hidden from assistive tech.
 */

/** Tilted concentric rings around a dot: an echo of the logo */
export const RingsField = () => (
    <svg className="field" viewBox="0 0 100 100" aria-hidden="true">
        <rect width="100" height="100" fill="var(--petrol)" />
        {Array.from({ length: 9 }, (_, i) => (
            <ellipse
                key={i}
                cx="50"
                cy="50"
                rx={8 + i * 5}
                ry={5 + i * 3.2}
                fill="none"
                stroke="var(--vermilion)"
                strokeWidth="1.6"
                transform="rotate(-25 50 50)"
            />
        ))}
        <circle cx="50" cy="50" r="5" fill="var(--saffron)" />
    </svg>
);

/** Concentric arcs rising from the bottom edge; fills whatever shape it's given */
export const ArcsField = () => (
    <svg className="field" viewBox="0 0 300 140" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <rect width="300" height="140" fill="var(--plum)" />
        {Array.from({ length: 12 }, (_, i) => (
            <circle key={i} cx="150" cy="160" r={150 - i * 12} fill={i % 2 ? 'var(--plum)' : i % 4 ? 'var(--saffron)' : 'var(--blush)'} />
        ))}
    </svg>
);

/** A lattice of alternating squares and discs, coloured by row */
export const DotsField = () => (
    <svg className="field" viewBox="0 0 300 140" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <rect width="300" height="140" fill="var(--pine)" />
        {['var(--blush)', 'var(--blush)', 'var(--saffron)', 'var(--saffron)', 'var(--vermilion)'].map((fill, y) =>
            Array.from({ length: 11 }, (_, x) => (
                <rect key={`${x}-${y}`} x={4 + x * 27} y={5 + y * 27} width="22" height="22" rx={y % 2 ? 11 : 3} fill={fill} />
            )),
        )}
    </svg>
);

/** Stacked isometric cubes, every other row offset by half a cube */
export const CubesField = () => (
    <svg className="field" viewBox="0 0 300 140" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <rect width="300" height="140" fill="var(--petrol)" />
        {Array.from({ length: 5 }, (_, y) =>
            Array.from({ length: 12 }, (_, x) => (
                <g key={`${x}-${y}`} transform={`translate(${(y % 2 ? 0 : 14) + x * 28} ${11 + y * 28}) scale(1.4)`}>
                    <path d="M0 -7l8 4-8 4-8-4z" fill="var(--paper)" />
                    <path d="M-8 -3l8 4v9l-8-4z" fill="var(--vermilion)" />
                    <path d="M8 -3l-8 4v9l8-4z" fill="var(--saffron)" />
                </g>
            )),
        )}
    </svg>
);
