import "server-only";

import { toBuffer } from "bwip-js/node";

export async function ticketQrPng(code: string) {
  return toBuffer({ bcid: "qrcode", text: code, scale: 7, padding: 12, backgroundcolor: "FFFFFF" });
}
