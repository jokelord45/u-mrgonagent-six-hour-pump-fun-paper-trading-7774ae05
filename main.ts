// Entrypoint: wire the selective flow scalp into the replay shim.
import { runBot } from './vendor/makefun-bot.ts';
import { createScalpBot } from './strategy.ts';

await runBot(createScalpBot());
