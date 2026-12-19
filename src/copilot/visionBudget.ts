import type { CanonicalChatMessage } from './canonicalRequest';
import { estimateTextTokens } from './helpers';
import { utf8ByteLength } from '../utf8';

export const VISION_DESCRIPTION_TOKENS_PER_IMAGE = 1_024;
const MAX_VISION_DESCRIPTION_IMAGES = 8;

/** Conservative reservation also covers captions retained from earlier turns. */
export function reservedVisionDescriptionTokens(imageCount: number): number {
  return VISION_DESCRIPTION_TOKENS_PER_IMAGE * Math.min(MAX_VISION_DESCRIPTION_IMAGES, Math.max(0, Math.floor(imageCount)));
}

/** Allowance for current-turn captions, including framing; historical captions keep their original text. */
export function visionDescriptionTokenBudget(
  imageCount: number,
  maxInputTokens: number,
  baseInputTokens = 0,
): number {
  const inputLimit = Number.isFinite(maxInputTokens) ? Math.max(0, Math.floor(maxInputTokens)) : 0;
  return Math.max(0, Math.min(
    reservedVisionDescriptionTokens(imageCount),
    Math.floor(inputLimit / 4),
    inputLimit - Math.max(0, Math.ceil(baseInputTokens)),
  ));
}

/** Base text/tool estimate; image reservations and protocol-specific reasoning are added separately. */
export function estimateCanonicalTextTokens(messages: readonly CanonicalChatMessage[]): number {
  let tokens = 0;
  for (const message of messages) {
    tokens += 4;
    for (const part of message.content) {
      if (part.kind === 'text') tokens += estimateTextTokens(part.value);
      else if (part.kind === 'toolCall') tokens += estimateTextTokens(part.name) + estimateTextTokens(part.inputJson);
      else if (part.kind === 'toolResult') {
        for (const nested of part.content) if (nested.kind === 'text') tokens += estimateTextTokens(nested.value);
      }
    }
  }
  return tokens;
}

/** Fits the final framed text to the same local estimator used by the host token count. */
export function truncateVisionDescription(
  description: string,
  tokenBudget: number,
  frame: (description: string) => string,
  maxBytes = Infinity,
): string {
  if (tokenBudget <= 0) return '';
  const fits = (text: string) => (maxBytes === Infinity || utf8ByteLength(text) <= maxBytes)
    && estimateTextTokens(text) <= tokenBudget;
  const value = description.trim();
  const complete = frame(value);
  if (fits(complete)) return complete;
  let framed = frame('…');
  if (!fits(framed)) return '';
  let lower = 1;
  let upper = value.length - 1;
  while (lower <= upper) {
    const middle = Math.floor((lower + upper) / 2);
    // Search UTF-16 offsets, but only frame complete code points.
    const cut = value.codePointAt(middle - 1)! > 0xffff ? middle - 1 : middle;
    const candidate = frame(`${value.slice(0, cut).trimEnd()}…`);
    if (fits(candidate)) {
      framed = candidate;
      lower = middle + 1;
    } else {
      upper = middle - 1;
    }
  }
  return framed;
}
