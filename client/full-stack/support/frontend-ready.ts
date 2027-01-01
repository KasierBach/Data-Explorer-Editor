import { chromium, type FullConfig } from '@playwright/test';

export default async function waitForFrontend(config: FullConfig) {
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage({ baseURL: config.projects[0].use.baseURL });
        const timeout = 120_000;
        const started = performance.now();
        // Vite can serve the HTML before its cold dependency transforms let React render.
        await page.goto('/login', { waitUntil: 'commit', timeout });
        await page.getByLabel(/^Email$/).waitFor({
            timeout: Math.max(1, timeout - (performance.now() - started)),
        });
    } finally {
        await browser.close();
    }
}
