import UIAbility from '@ohos.app.ability.UIAbility';
import window from '@ohos.window';
import webview from '@ohos.web.webview';
import { configureCheckingRenderer } from 'embedding';

export let checkingStartupFailure: string = 'Checking renderer startup not initialized';
let checkingStartupAttempted: boolean = false;

export default class BuildAbility extends UIAbility {
  onCreate(): void {
    if (checkingStartupAttempted) return;
    checkingStartupAttempted = true;
    let stage: string = 'initializeWebEngine';
    try {
      // Initialize once on the ability thread, before configuring or mounting Web.
      webview.WebviewController.initializeWebEngine();
      stage = 'configureCheckingRenderer';
      configureCheckingRenderer();
      checkingStartupFailure = '';
    } catch (error) {
      checkingStartupFailure = stage + ': ' + (error instanceof Error ? error.message : String(error));
    }
  }

  onWindowStageCreate(stage: window.WindowStage): void {
    stage.loadContent('pages/Index');
  }
}
