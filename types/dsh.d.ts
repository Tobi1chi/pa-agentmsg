import type { ModelSelection } from "@deepseek-ai/dsh-agent";

// These services are supplied by the DSH base bundle at runtime.
declare module "@deepseek-ai/cordis" {
  interface Context {
    loader: { await(): Promise<void> };
    agentDefaultModel: { currentSelection(): ModelSelection };
    systemPrompt: { section(section: {
      name: string; order: number; interpolate: boolean; text: string;
    }): () => void };
  }
}
