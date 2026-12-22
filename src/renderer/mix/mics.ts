import dynamic from "./icons/dynamic.webp";
import condenser from "./icons/condenser.webp";
import headset from "./icons/headset.webp";
import webcam from "./icons/webcam.webp";
import clipOn from "./icons/clip-on.webp";
import usb from "./icons/usb.webp";
import type { MicLook } from "./model";

const ART: Record<MicLook, string> = { dynamic, condenser, headset, webcam, "clip-on": clipOn, usb };
export const MIC_LOOKS: [MicLook, string][] = [
  ["dynamic", "Dynamic"], ["condenser", "Condenser"], ["headset", "Headset"],
  ["webcam", "Webcam"], ["clip-on", "Clip-on"], ["usb", "USB mic"],
];
export const micArt = (look: MicLook | undefined) => ART[look ?? "dynamic"] ?? dynamic;
