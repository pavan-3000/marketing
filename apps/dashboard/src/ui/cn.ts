import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Teach tailwind-merge our custom tokens (index.css @theme) so e.g.
// `text-body` is treated as a font size, not a color, and doesn't
// knock out `text-white` / `text-primary-foreground`.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["caption", "body-sm", "body", "title-sm", "title", "page-title"],
      radius: ["control", "card"],
      shadow: ["card", "overlay"],
    },
  },
});

/** Merge class names, letting later Tailwind classes win over earlier ones. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
