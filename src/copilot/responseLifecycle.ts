import * as vscode from 'vscode';
import type { ExtensionConfig } from '../config/config';
import type { RelayProtocol } from '../relay/types';
import { ClaudeRefusalError } from '../relay/claude';
import { t } from '../l10n';
import { toLanguageModelError } from './connection';
import { createRequestDiagnostics } from './requestDiagnostics';
import { cacheStats } from './cacheStats';
import type { CacheRouteId } from './catalogIdentity';
import type { DebugLogger, RequestDiagnostics } from './requestDiagnostics';
import { ResponsePartEmitter } from './responsePartEmitter';
import type { CanonicalChatRequestSnapshot, CanonicalChatResponseOptions } from './canonicalRequest';
import type { RoutedModel } from '../relay/types';

interface ResponseLifecycleContext {
  readonly cacheRouteId: CacheRouteId;
  readonly config: ExtensionConfig;
  readonly model: vscode.LanguageModelChatInformation;
  readonly progress: vscode.Progress<vscode.LanguageModelResponsePart>;
  readonly token: vscode.CancellationToken;
  readonly debug: DebugLogger;
}

export interface ProtocolResponseContext extends ResponseLifecycleContext {
  readonly routedModel: RoutedModel;
  readonly messages: CanonicalChatRequestSnapshot;
  readonly options: CanonicalChatResponseOptions;
  readonly apiKey: string;
  readonly protocolIdentity: string;
}

/** Settles streamed output and diagnostics after protocol-specific validation and publication. */
export async function runResponseLifecycle(
  context: ResponseLifecycleContext,
  protocol: RelayProtocol,
  messageCount: number,
  toolCount: number,
  operation: (output: ResponsePartEmitter, diagnostics: RequestDiagnostics) => Promise<void>,
): Promise<void> {
  const { config, model, progress, token, debug } = context;
  const diagnostics = createRequestDiagnostics(debug, config, protocol, model.id, messageCount, toolCount);
  // A host callback may cancel synchronously while a buffered batch is draining.
  const report = (part: vscode.LanguageModelResponsePart): void => {
    if (token.isCancellationRequested) throw new vscode.CancellationError();
    progress.report(part);
    if (token.isCancellationRequested) throw new vscode.CancellationError();
  };
  const output = new ResponsePartEmitter({ report });
  let usageReported = false;
  const reportUsage = (): void => {
    if (usageReported || token.isCancellationRequested) return;
    const usage = diagnostics.getUsage();
    if (!usage) return;
    usageReported = true;
    // Agent Host's BYOK bridge consumes OpenAI-shaped JSON in a `usage` data part.
    report(new vscode.LanguageModelDataPart(Buffer.from(JSON.stringify(usage), 'utf8'), 'usage'));
  };
  try {
    await operation(output, diagnostics);
    if (token.isCancellationRequested) throw new vscode.CancellationError();
    output.flush();
    reportUsage();
    diagnostics.complete();
    cacheStats.record(context.cacheRouteId, config.profileName, model.name, protocol, diagnostics.getCacheUsage());
  } catch (error) {
    if (!token.isCancellationRequested) {
      try {
        output.flush();
        reportUsage();
      } catch {
        // A progress failure must not replace the original transport error.
      }
    }
    if (token.isCancellationRequested) {
      output.discard();
      diagnostics.cancelled();
      throw new vscode.CancellationError();
    }
    diagnostics.failed(error);
    if (error instanceof ClaudeRefusalError) {
      throw vscode.LanguageModelError.Blocked(t('Claude declined this request. Please revise your message.'));
    }
    throw toLanguageModelError(error);
  }
}
