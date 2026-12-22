// Pure part of ./safe-area.web.ts: the computed padding of the hidden probe element as insets.

export interface EdgeInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

const px = (value: string | undefined): number => {
  const n = Number.parseFloat(value ?? "");
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** CSS lengths such as "47px" (an unsupported env() computes to "0px" or ""), rounded to whole pixels. */
export function insetsFromPadding(style: {
  paddingTop?: string;
  paddingRight?: string;
  paddingBottom?: string;
  paddingLeft?: string;
}): EdgeInsets {
  return {
    top: Math.round(px(style.paddingTop)),
    right: Math.round(px(style.paddingRight)),
    bottom: Math.round(px(style.paddingBottom)),
    left: Math.round(px(style.paddingLeft)),
  };
}
