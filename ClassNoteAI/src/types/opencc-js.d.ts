// opencc-js ships types for its bundled entry points only. We import the
// library core plus just the two dictionaries we need (Simplified → Traditional in
// Taiwan standard character forms), which keeps ~1 MB of unrelated
// dictionaries (Hong Kong, Japanese, reverse tables) out of the build.
declare module 'opencc-js/from/cn' {
  import type { DictGroup } from 'opencc-js/core';
  const groups: readonly DictGroup[];
  export default groups;
}

declare module 'opencc-js/to/tw' {
  import type { DictGroup } from 'opencc-js/core';
  const groups: readonly DictGroup[];
  export default groups;
}
