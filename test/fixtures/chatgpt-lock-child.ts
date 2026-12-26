// Defensive lock lifecycle fixture; only receives a disposable test directory.
import { fileStore } from '../../server/chatgpt-store.ts';
try {
  const store = fileStore(process.argv[2]);
  store.save(store.load());
  process.send?.('locked');
  process.on('message', () => { store.close(); process.exit(0); });
} catch { process.send?.('busy'); process.disconnect?.(); }
