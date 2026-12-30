// Enroll the sample workspace and add the backup through the Factory RPCs.
import { add, close, enroll } from './acceptance-lib.mjs';

try {
  await enroll('storefront');
  const added = await add('storefront', 'B', 'backup');
  console.log(added.text);
} finally {
  await close();
}
