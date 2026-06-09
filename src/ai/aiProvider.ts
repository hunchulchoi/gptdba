import { CompletionRequest, CompletionResult } from "../domain/types";

export interface AiProvider {
  id: string;
  embed(texts: string[]): Promise<number[][]>;
  complete(request: CompletionRequest): Promise<CompletionResult>;
}
