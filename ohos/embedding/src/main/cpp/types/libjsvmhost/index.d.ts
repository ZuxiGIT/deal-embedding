declare module 'libjsvmhost.so' {
  interface JsvmHostBridge {
    sync(name: string, argsJson: string): string;
    async(name: string, argsJson: string): Promise<string>;
    /** Internal, single-use boot barrier. After private registry open, await this
     * before sync/async/registerDeclarations. Supply JSON.stringify(opened.saved),
     * including []: at most 256 records and 8 Mi UTF-16 code units (not UTF-8 bytes).
     * Resolves to '' only after controller initialization. Startup rejection codes
     * are prefixes in Error.message (INVALID_ARGUMENT, LIMIT, ALREADY_INITIALIZED,
     * HOST_FAILED). Any rejection aborts registration; never retry unconfigured.
     */
    configureSavedBootstrap(savedJson: string): Promise<string>;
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
