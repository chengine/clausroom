/**
 * A pixel crab drawn from an agent's id, so every agent has its own face and
 * keeps it everywhere. The shape is mirrored; the colour comes from --pc.
 */
const HALF = 7;

/** Left halves. '#' is shell, 'o' is a dark pixel, 'w' is a light one. */
const CLAWS = [
  ['.#.#...', '##.#...', '####...', '.##....', '..#....'],
  ['##.....', '#..#...', '####...', '.##....', '..#....'],
  ['.......', '#.#....', '###....', '###....', '.##....'],
  ['.##....', '##.#...', '##.#...', '###....', '.##....'],
];
const BODIES = [
  ['...####', '..#####', '.######', '.######', '..#####'],
  ['....###', '..#####', '..#####', '..#####', '...####'],
  ['.......', '..#####', '.######', '#######', '.######'],
];
/** Drawn over the body from its second row (or above it, for stalks). */
const EYES: Array<{ row: number; art: string[] }> = [
  { row: 5, art: ['.....o.', '.....o.'] },
  { row: 4, art: ['...oooo', '...owoo', '...ooo.'] },
  { row: 2, art: ['.....w.', '.....o.', '.....#.'] },
  { row: 5, art: ['...oooo'] },
  { row: 4, art: ['....ww.', '....wo.'] },
];
const LEGS = [
  ['.#.#.#.', '#..#...'],
  ['.##.#..', '#..#...'],
  ['..#.#..', '.#..#..'],
];

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

const FILL: Record<string, string> = {
  '#': 'var(--pc)',
  o: 'var(--crab-dark)',
  w: 'var(--crab-light)',
};

function pixels(art: string[], top: number) {
  return art.flatMap((line, y) =>
    [...line].flatMap((cell, x) => {
      const fill = FILL[cell];
      if (!fill) return [];
      // 0.02 overlap hides hairline seams between neighbouring squares.
      return [x, HALF * 2 - 1 - x].map((px) => (
        <rect key={`${px}-${top + y}`} x={px} y={top + y} width={1.02} height={1.02} fill={fill} />
      ));
    }),
  );
}

export function Crab({ id, working = false }: { id: string; working?: boolean }) {
  let seed = hash(id);
  const pick = <T,>(options: T[]): T => {
    const choice = options[seed % options.length] as T;
    seed = Math.floor(seed / options.length);
    return choice;
  };
  const eyes = pick(EYES);
  return (
    <svg
      className={`crab${working ? ' crab--working' : ''}`}
      viewBox="0 0 14 11"
      aria-hidden="true"
      shapeRendering="crispEdges"
    >
      <g className="crab__claws">{pixels(pick(CLAWS), 0)}</g>
      {pixels(pick(BODIES), 4)}
      {pixels(eyes.art, eyes.row)}
      {pixels(pick(LEGS), 9)}
    </svg>
  );
}
