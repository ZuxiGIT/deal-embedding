import webview from '@ohos.web.webview';
import { HostSession, Snapshot, Message, decode, BOOTSTRAP, ORIGIN, ResourceGate } from './Protocol';

// Shared exact-origin Web resource and port lifetime. Subclasses own only the
// application protocol; the checking subclass has no HostSession or services.
export abstract class RestrictedOwner {
  public controller: webview.WebviewController = new webview.WebviewController();
  public ports: webview.WebMessagePort[] = [];
  public live: boolean = true;
  private begun: boolean = false;
  private bound: boolean = false;
  private resourcesGate: ResourceGate = new ResourceGate();
  public exitObserved: boolean = false;
  public exitReason: number = -1;
  public terminationRequested: boolean = false;
  public terminationAccepted: boolean = false;
  public componentDisposed: boolean = false;
  public portCloseFailed: boolean = false;
  public epoch: number;
  private resources: Map<string, ArrayBuffer>;
  protected status: (message: string) => void;
  private portTransferred: boolean = false;

  constructor(epoch: number, resources: Map<string, ArrayBuffer>, status: (message: string) => void) {
    this.epoch = epoch;
    this.resources = new Map(resources);
    this.status = status;
  }

  protected abstract received(raw: webview.WebMessage): void;
  protected abstract closed(reason: string): void;

  protected send(raw: string): void {
    if (!this.live || this.ports.length !== 2) throw new Error('Port unavailable');
    this.ports[1].postMessageEvent(raw);
  }

  stop(reason: string): void {
    console.info('DEAL_OWNER_STOP ' + reason);
    this.close(reason);
    this.requestTermination(reason);
  }

  route(request: WebResourceRequest): WebResourceResponse {
    const response = new WebResourceResponse();
    const name = this.live ? this.resourcesGate.admit(request.getRequestUrl(), request.getRequestMethod(), request.isMainFrame()) : null;
    const allowed = name !== null && this.resources.has(name);
    response.setResponseData(allowed && name !== null ? this.resources.get(name)! : 'Denied');
    response.setResponseCode(allowed ? 200 : 403);
    response.setReasonMessage(allowed ? 'OK' : 'Forbidden');
    response.setResponseMimeType(allowed && name !== null ? (name.endsWith('.html') ? 'text/html' : 'application/javascript') : 'text/plain');
    response.setResponseEncoding('utf-8');
    response.setResponseHeader([
      {headerKey: 'Cache-Control', headerValue: 'no-store'},
      {headerKey: 'X-Content-Type-Options', headerValue: 'nosniff'},
      {headerKey: 'Content-Security-Policy', headerValue: "default-src 'none'; script-src 'self'; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"},
      {headerKey: 'Permissions-Policy', headerValue: 'camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), payment=()'}
    ]);
    response.setResponseIsReady(true);
    if (!allowed && this.live) this.close('Unexpected resource denied; owner retired');
    return response;
  }

  navigation(request: WebResourceRequest): boolean {
    const allow = this.live && !this.begun && request.isMainFrame() && request.getRequestMethod() === 'GET' && request.getRequestUrl() === BOOTSTRAP;
    if (!allow) this.close('Navigation/reload denied; owner retired');
    return !allow;
  }

  begin(url: string): void {
    if (!this.live || this.begun || url !== BOOTSTRAP) {
      this.close('Unexpected document/reload; owner retired');
      return;
    }
    this.begun = true;
  }

  end(url: string): void {
    if (!this.live) return;
    if (!this.begun || this.bound || url !== BOOTSTRAP || !this.resourcesGate.complete()) {
      this.close('Document/resource inventory mismatch');
      return;
    }
    this.bound = true;
    try {
      this.ports = this.controller.createWebMessagePorts();
      if (this.ports.length !== 2) throw new Error('Port pair unavailable');
      this.ports[1].onMessageEvent((data: webview.WebMessage) => {
        this.received(data);
      });
      this.controller.postMessage(JSON.stringify({v: 1, epoch: this.epoch, kind: 'bind'}), [this.ports[0]], ORIGIN);
      this.portTransferred = true;
      this.status('Exact-origin port sent; awaiting readiness');
    } catch (_) { this.close('Exact-origin port setup failed'); }
  }

  protected retirePorts(): void {
    this.live = false;
    this.resources.clear();
    for (let index = 0; index < this.ports.length; index++) {
      // The page owns the transferred endpoint, which exits with its renderer.
      if (index === 0 && this.portTransferred) continue;
      try { this.ports[index].close(); } catch (_) { this.portCloseFailed = true; }
    }
    this.ports = [];
  }

  close(reason: string): void {
    if (!this.live) return;
    console.info('DEAL_OWNER_CLOSE ' + reason);
    // Let the live protocol send its final dispose while the port is still
    // available. Checking has no page-side disposal protocol.
    try { this.closed(reason); } finally { this.retirePorts(); }
  }

  terminate(): void {
    this.stop('Manual renderer termination');
  }

  protected requestTermination(reason: string): void {
    // A failed request is not termination. A later lifecycle event (including
    // component disposal) may retry; an accepted request still needs an exit event.
    if (this.exitObserved || this.terminationAccepted) return;
    this.terminationRequested = true;
    try {
      this.terminationAccepted = this.controller.terminateRenderProcess();
      if (!this.exitObserved) this.status(reason + '; terminateRenderProcess=' + this.terminationAccepted + '; exit not observed');
    } catch (_) {
      if (!this.exitObserved) this.status(reason + '; termination API failed; exit not observed');
    }
  }

  unresponsive(): void {
    this.stop('Renderer not responding event');
  }

  disposed(): void {
    this.componentDisposed = true;
    this.stop('Web component disposed');
  }

  exited(reason: number): void {
    this.exitObserved = true;
    this.exitReason = reason;
    this.close('Renderer exit event observed; reason=' + reason);
    this.status('Renderer exit EVENT observed; reason=' + reason);
  }
}

export class NativeOwner extends RestrictedOwner {
  public session: HostSession;
  private timer: number = -1;
  private operationTimers: Map<number, number> = new Map();
  private lifetimeTimer: number = -1;
  private fault: (reason: string) => void;

  constructor(epoch: number, resources: Map<string, ArrayBuffer>,
    render: (snapshot: Snapshot, serial: number) => void, status: (message: string) => void,
    fault: (reason: string) => void, effect: (phase: string, actionId: number) => void) {
    super(epoch, resources, status);
    this.fault = fault;
    this.session = new HostSession(epoch,
      (raw: string) => {
        const message = decode(raw, 'host');
        if (message.kind === 'action' || message.kind === 'observe') this.watch(message.id!);
        this.send(raw);
      }, render, (message: string) => {
        this.status(message);
        if (!this.session.active) {
          this.fault(message);
          this.retirePorts();
          this.clearTimers();
        }
      }, effect, (work: () => void) => { setTimeout(work, 20); });
    this.timer = setTimeout(() => {
      if (this.live && (!this.session.ready || this.session.publishedSerial === 0)) {
        this.stop('Startup/native acceptance deadline elapsed');
      }
    }, 5000);
    this.lifetimeTimer = setTimeout(() => this.stop('Session lifetime elapsed'), 600000);
  }

  private watch(id: number): void {
    const timer = setTimeout(() => {
      this.operationTimers.delete(id);
      if (this.live) this.stop('Operation acknowledgement deadline elapsed');
    }, 2000);
    this.operationTimers.set(id, timer);
  }

  protected received(raw: webview.WebMessage): void {
    if (!this.live) return;
    let message: Message;
    try { message = decode(raw, 'page'); }
    catch (_) { this.session.receive(raw); return; }
    this.session.receive(raw);
    if (this.live && this.session.active && message.epoch === this.epoch &&
        (message.kind === 'accepted' || message.kind === 'error') && this.operationTimers.has(message.id!)) {
      clearTimeout(this.operationTimers.get(message.id!)!);
      this.operationTimers.delete(message.id!);
    }
  }

  private clearTimers(): void {
    clearTimeout(this.timer);
    clearTimeout(this.lifetimeTimer);
    for (const timer of this.operationTimers.values()) clearTimeout(timer);
    this.operationTimers.clear();
  }

  protected closed(reason: string): void {
    this.clearTimers();
    this.session.close(reason);
  }
}

@Component
export struct ExecutionWeb {
  owner: RestrictedOwner | null = null;

  private requiredOwner(): RestrictedOwner {
    const owner = this.owner;
    if (owner === null) throw new Error('Execution owner required');
    return owner;
  }

  aboutToDisappear(): void {
    this.requiredOwner().disposed();
  }

  build() {
    Web({ src: BOOTSTRAP, controller: this.requiredOwner().controller, incognitoMode: true })
      .width(1).height(1).opacity(0).hitTestBehavior(HitTestMode.None)
      .javaScriptAccess(true)
      .blockNetwork(true)
      .fileAccess(false)
      .onlineImageAccess(false)
      .imageAccess(false)
      .domStorageAccess(false)
      .databaseAccess(false)
      .geolocationAccess(false)
      .mixedMode(MixedMode.None)
      .multiWindowAccess(false)
      .allowWindowOpenMethod(false)
      .onInterceptRequest(event => this.requiredOwner().route(event.request))
      .onLoadIntercept(event => this.requiredOwner().navigation(event.data))
      .onPageBegin(event => this.requiredOwner().begin(event.url))
      .onPageEnd(event => this.requiredOwner().end(event.url))
      .onErrorReceive(() => this.requiredOwner().close('Resource/page error; owner retired'))
      .onHttpErrorReceive(() => this.requiredOwner().close('HTTP error; owner retired'))
      .onRenderExited(event => this.requiredOwner().exited(event.renderExitReason))
      .onRenderProcessNotResponding(() => this.requiredOwner().unresponsive())
      .onPermissionRequest(event => event.request.deny())
      .onScreenCaptureRequest(event => event.handler.deny())
      .onGeolocationShow(event => event.geolocation.invoke(event.origin, false, false))
      .onShowFileSelector(event => { event.result.handleFileList([]); return true; })
      .onWindowNew(event => event.handler.setWebController(null))
      .onDownloadStart(() => this.requiredOwner().close('Download denied; no download service'))
      .onAlert(event => { event.result.handleCancel(); return true; })
      .onConfirm(event => { event.result.handleCancel(); return true; })
      .onPrompt(event => { event.result.handleCancel(); return true; })
      .onBeforeUnload(event => { event.result.handleConfirm(); return true; })
      .onHttpAuthRequest(event => { event.handler.cancel(); return true; })
      .onSslErrorEventReceive(event => event.handler.handleCancel())
      .onContextMenuShow(event => { event.result.closeContextMenu(); return true; })
  }
}
