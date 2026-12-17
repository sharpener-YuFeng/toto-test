/** Screenshot helper. PNG bytes are delivered only to the runtime evidence sink. */
import { Page } from '@playwright/test';
import * as path from 'node:path';
import { emitRequiredEvidence, getRuntime, resolveRuntimePath } from '../../shared/runtime';
import { waitLoadingGone } from './wait-helpers';

export interface ScreenshotOptions {
  dir?: string;
  name?: string;
  fullPage?: boolean;
}

export async function screenshotAfterLoading(page: Page, optionsOrPath: ScreenshotOptions | string = {}): Promise<void> {
  const options: ScreenshotOptions = typeof optionsOrPath === 'string'
    ? { dir: path.dirname(optionsOrPath), name: path.basename(optionsOrPath, '.png') }
    : optionsOrPath;
  const { dir = 'screenshots', name = `screenshot-${Date.now()}`, fullPage = false } = options;
  const runtime = getRuntime();
  const resolvedDir = resolveRuntimePath(runtime.outputDirectory, dir);
  const logicalDir = path.relative(runtime.outputDirectory, resolvedDir).split(path.sep).join('/');
  const safeName = path.basename(name).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 100) || 'screenshot';

  await waitLoadingGone({ page });
  const content = await page.screenshot({ fullPage });
  await emitRequiredEvidence({
    kind: 'screenshot',
    name: [logicalDir, `${safeName}.png`].filter(Boolean).join('/'),
    mimeType: 'image/png',
    content,
    metadata: { fullPage },
  });
}
