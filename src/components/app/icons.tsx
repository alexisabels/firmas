import type { SVGProps } from "react";

const base = {
  width: 16,
  height: 16,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const
};

export function IconClose(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
    </svg>
  );
}

export function IconChevronLeft(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M10 3l-5 5 5 5" />
    </svg>
  );
}

export function IconChevronRight(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M6 3l5 5-5 5" />
    </svg>
  );
}

export function IconTrash(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M3 4h10M6.5 4V2.5h3V4M5 4l.5 9h5L11 4M7 6.5v5M9 6.5v5" />
    </svg>
  );
}

export function IconPencil(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M2.5 13.5L3.5 10l7-7 2.5 2.5-7 7L2.5 13.5zM9.5 4l2.5 2.5" />
    </svg>
  );
}

export function IconPlus(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M8 3v10M3 8h10" />
    </svg>
  );
}

export function IconUpload(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M8 10V2.5M5 5.5l3-3 3 3M3 11.5V13a.5.5 0 00.5.5h9A.5.5 0 0013 13v-1.5" />
    </svg>
  );
}

export function IconDownload(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M8 2.5V10M5 7l3 3 3-3M3 11.5V13a.5.5 0 00.5.5h9A.5.5 0 0013 13v-1.5" />
    </svg>
  );
}

export function IconRotate(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M13 8a5 5 0 11-1.5-3.5M13 2.5V5h-2.5" />
    </svg>
  );
}

export function IconCheck(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M3 8.5l3.5 3L13 5" />
    </svg>
  );
}

export function IconAlert(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M8 2L1.5 13.5h13L8 2zM8 6.5v3M8 11.5v.01" />
    </svg>
  );
}

export function IconLock(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <rect x="3" y="7" width="10" height="6.5" rx="0.5" />
      <path d="M5 7V5a3 3 0 016 0v2" />
    </svg>
  );
}

export function IconDrag(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <circle cx="6" cy="4" r="0.5" fill="currentColor" />
      <circle cx="10" cy="4" r="0.5" fill="currentColor" />
      <circle cx="6" cy="8" r="0.5" fill="currentColor" />
      <circle cx="10" cy="8" r="0.5" fill="currentColor" />
      <circle cx="6" cy="12" r="0.5" fill="currentColor" />
      <circle cx="10" cy="12" r="0.5" fill="currentColor" />
    </svg>
  );
}

export function IconPanelLeft(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <rect x="2" y="3" width="12" height="10" rx="0.5" />
      <line x1="6" y1="3" x2="6" y2="13" />
    </svg>
  );
}

export function IconPanelRight(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <rect x="2" y="3" width="12" height="10" rx="0.5" />
      <line x1="10" y1="3" x2="10" y2="13" />
    </svg>
  );
}

export function IconUndo(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M3 8h7a3 3 0 010 6H6.5" />
      <path d="M5.5 5.5L3 8l2.5 2.5" />
    </svg>
  );
}

export function IconRedo(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M13 8H6a3 3 0 000 6h3.5" />
      <path d="M10.5 5.5L13 8l-2.5 2.5" />
    </svg>
  );
}

export function IconHelp(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <circle cx="8" cy="8" r="6" />
      <path d="M6 6.5a2 2 0 014 0c0 1.5-2 1.5-2 3" />
      <path d="M8 11.5v.01" />
    </svg>
  );
}

export function IconShieldCheck(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base} {...props}>
      <path d="M8 1.5l5 1.5v4.5c0 3-2 5.5-5 6.5-3-1-5-3.5-5-6.5V3l5-1.5z" />
      <path d="M5.5 8l2 2 3-3.5" />
    </svg>
  );
}

export function IconSignaturePreview(props: SVGProps<SVGSVGElement>) {
  // Una rúbrica curva sobre una línea de firma — suficientemente
  // reconocible como "aquí va una firma" sin ser caricaturesco.
  return (
    <svg {...base} {...props} viewBox="0 0 24 24">
      <path d="M3 14c2-3 4-5 6-5 1.5 0 1.5 2 0 3-2 1.4-2 1.4 0 1.5 2 .1 4-1 6-3" />
      <path d="M3 19h18" />
    </svg>
  );
}
