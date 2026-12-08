declare module 'libjsvmhost.so' {
  interface JsvmHostBridge {
    sync(name: string, argsJson: string): string;
    async(name: string, argsJson: string): Promise<string>;
    registerEmbedding(handler: (opJson: string) => void): void;
    deliverMechanism(replyJson: string): void;
    getCompiled(experienceId: string): string;
    generationMetrics(experienceId: string): string;
    configureGeneration(configJson: string): string;
    registerDeclarations(declsJson: string): string;
    storeCompiled(deal: string, dealui: string, compiled: string): string;
    getCompileAssets(): string;
    recordCompileNs(ns: number): void;
  }
  const bridge: JsvmHostBridge;
  export default bridge;
}
