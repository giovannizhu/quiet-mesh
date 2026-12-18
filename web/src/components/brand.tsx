import { Network } from "iconoir-react";

export function BrandMark({ size = 16 }: { size?: number }) {
  return (
    <span className="brand-mark" aria-hidden="true">
      <Network width={size} height={size} strokeWidth={1.8} />
    </span>
  );
}
