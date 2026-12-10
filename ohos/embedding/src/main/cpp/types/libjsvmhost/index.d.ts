declare module 'libjsvmhost.so' {
  interface JsvmHostBridge {
    sync(name: string, argsJson: string): string;
    async(name: string, argsJson: string): Promise<string>;
    registerEmbedding(handler: (opJson: string) => void): void;
    deliverMechanism(replyJson: string): void;
    getCompiled(experienceId: string): string;
    registerGeneration(handler: (owner: string, ticket: string, opJson: string) => void): boolean;
    deliverGeneration(owner: string, ticket: string, replyJson: string): boolean;
    registerDeclarations(declsJson: string): string;
    storeCompiled(deal: string, dealui: string, compiled: string): string;
    getCompileAssets(): string;
    getCheckedInputs(): string;
  }
  const bridge: JsvmHostBridge;
  export default bridge;
}
