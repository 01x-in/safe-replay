// Attributes that shape the page but do not carry content. All others are dropped.
export const STRUCTURAL = new Set(
  (
    'class id type role dir lang width height colspan rowspan rel media rows cols size disabled ' +
    'readonly open hidden multiple tabindex aria-hidden aria-expanded aria-disabled ' +
    'viewbox d fill stroke stroke-width stroke-linecap stroke-linejoin fill-rule clip-rule ' +
    'cx cy r rx ry x y x1 y1 x2 y2 points transform preserveaspectratio xmlns'
  ).split(' '),
);
