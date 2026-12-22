import { icons } from "../../../openwave/streamdeck/com.setsu.mix.sdPlugin/bin/icons.js";

const set = icons as Record<string, string>;
// the picker offers these, the rest of icons.js is for deck key states
export const PICKABLE = [
  "headphones", "radio", "mic", "vocal", "tv", "chat", "users", "music", "disc", "guitar", "piano", "monitor",
  "laptop", "phone", "game", "swords", "crosshair", "trophy", "browser", "video", "film", "cast", "tower",
  "podcast", "speaker", "volume", "bell", "zap", "bolt", "flame", "sparkles", "star", "heart", "ghost", "bot",
  "coffee", "book", "moon", "car", "lines",
];

// markup comes from our own generated file, never from config (the engine only stores the key)
export default function Icon({ name, size = 16, className }: { name: string; size?: number; className?: string }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      dangerouslySetInnerHTML={{ __html: set[name] ?? set.lines }}
    />
  );
}
