import { describe, expect, it } from 'vitest';
import { PathIndex, resolveImport } from '../src/indexer/importResolver.js';

const idx = new PathIndex([
  'src/billing/service.ts',
  'src/db/index.ts',
  'src/models/user.ts',
  'src/utils/money.tsx',
  'app/__init__.py',
  'app/models.py',
  'app/services/orders.py',
  'internal/db/pool.go',
  'internal/db/pool_test.go',
  'src/main/java/com/acme/billing/model/Invoice.java',
  'src/lib.rs',
  'src/billing/mod.rs',
  'include/acme/money.h',
]);

describe('resolveImport', () => {
  it('resolves TS/JS relative imports with extension and index fallbacks', () => {
    expect(resolveImport('src/billing/service.ts', '../db', 'typescript', idx)).toEqual(['src/db/index.ts']);
    expect(resolveImport('src/billing/service.ts', '../models/user.js', 'typescript', idx)).toEqual(['src/models/user.ts']);
    expect(resolveImport('src/billing/service.ts', '@/utils/money', 'typescript', idx)).toEqual(['src/utils/money.tsx']);
    expect(resolveImport('src/billing/service.ts', 'lodash', 'typescript', idx)).toEqual([]);
  });

  it('resolves Python absolute and relative imports', () => {
    expect(resolveImport('app/services/orders.py', '..models', 'python', idx)).toEqual(['app/models.py']);
    expect(resolveImport('app/services/orders.py', 'app.models', 'python', idx)).toEqual(['app/models.py']);
    expect(resolveImport('app/services/orders.py', 'app', 'python', idx)).toEqual(['app/__init__.py']);
  });

  it('resolves Go packages to non-test files and skips stdlib', () => {
    expect(resolveImport('cmd/main.go', 'github.com/acme/app/internal/db', 'go', idx)).toEqual(['internal/db/pool.go']);
    expect(resolveImport('cmd/main.go', 'net/http', 'go', idx)).toEqual([]);
  });

  it('resolves Java, Rust and C includes', () => {
    expect(resolveImport('X.java', 'com.acme.billing.model.Invoice', 'java', idx)).toEqual(['src/main/java/com/acme/billing/model/Invoice.java']);
    expect(resolveImport('src/main.rs', 'crate::billing::Invoice', 'rust', idx)).toEqual(['src/billing/mod.rs']);
    expect(resolveImport('src/money.c', 'acme/money.h', 'c', idx)).toEqual(['include/acme/money.h']);
  });
});
