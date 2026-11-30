import * as vscode from 'vscode';

/**
 * Host-private extension points, kept in one place.
 *
 * None of these are part of the stable `vscode` API that `engines.vscode` and
 * `@types/vscode` describe. The host forwards them when present and ignores them
 * otherwise, so each one must degrade to a working but plainer experience.
 */

/** Per-model price rates the host renders in the model card. */
export interface HostTokenPrices {
  readonly inputPrice?: number;
  readonly outputPrice?: number;
  readonly cachePrice?: number;
  readonly cacheWritePrice?: number;
}

/**
 * Fields the host reads from LanguageModelChatInformation beyond the stable
 * typings: BYOK marking, picker visibility, pricing and the configuration schema
 * that drives the context-size and reasoning-effort pickers.
 */
export type HostModelInformation = vscode.LanguageModelChatInformation & {
  readonly isBYOK: true;
  readonly isUserSelectable: boolean;
  readonly statusIcon?: vscode.ThemeIcon;
  readonly inputCost?: number;
  readonly outputCost?: number;
  readonly cacheCost?: number;
  readonly cacheWriteCost?: number;
  readonly longContextInputCost?: number;
  readonly longContextOutputCost?: number;
  readonly longContextCacheCost?: number;
  readonly longContextCacheWriteCost?: number;
  readonly pricing?: {
    readonly multiplier: number;
    readonly tokenPrices: HostTokenPrices & {
      readonly longContext?: HostTokenPrices;
      readonly contextMax?: number;
    };
  };
  readonly priceCategory?: 'low' | 'medium' | 'high' | 'very_high';
  readonly configurationSchema?: object;
};

/** Constructor of the proposed thinking part, as exposed by hosts that have it. */
export type HostThinkingPartConstructor = new (
  value: string,
  id?: string,
  metadata?: Record<string, unknown>,
) => vscode.LanguageModelResponsePart;

/**
 * The thinking part class is a proposed API surface. A host module may expose it,
 * omit it, or throw on unknown properties, so every failure degrades the same way.
 */
export function hostThinkingPart(): HostThinkingPartConstructor | undefined {
  try {
    const constructor = (vscode as unknown as { LanguageModelThinkingPart?: HostThinkingPartConstructor }).LanguageModelThinkingPart;
    return typeof constructor === 'function' ? constructor : undefined;
  } catch {
    return undefined;
  }
}

/** True when the value is an instance of the host's thinking part class. */
export function isHostThinkingPart(value: unknown): value is object {
  const ThinkingPart = hostThinkingPart();
  return !!ThinkingPart && value instanceof ThinkingPart;
}