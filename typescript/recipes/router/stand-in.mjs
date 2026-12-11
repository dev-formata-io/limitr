// Loaded before each of the tutorial's Router programs (tutorial.mjs): its router calls the stand-in API, and so does
// its Anthropic SDK client, instead of Anthropic. The programs themselves stay as their chapters show them.
import { Limitr } from '@formata/limitr';

const api = process.env.LIMITR_TUTORIAL_API;
process.env.ANTHROPIC_BASE_URL = api;
const router = Limitr.prototype.router;
Limitr.prototype.router = async function (init = {}) {
    this.doc.allowPrivateNetwork();
    return await router.call(this, {
        ...init,
        providers: { anthropic: { url: api }, ...(init.providers ?? {}) },
        hosts: { anthropic: [new URL(api).host], ...(init.hosts ?? {}) },
    });
};
