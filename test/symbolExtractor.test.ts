import { describe, expect, it } from 'vitest';
import { enclosingSymbol, extractSymbols } from '../src/indexer/symbolExtractor.js';

describe('TypeScript AST extractor', () => {
  const src = `/**
 * Billing service: charges customers and records invoices.
 */
import { db } from './db';
import type { User } from '../models/user.js';
const lodash = require('lodash');

export interface Invoice { id: string; total: number }

export class BillingService {
  constructor(private readonly gateway: Gateway) {}

  async charge(user: User, amount: number): Promise<Invoice> {
    validateAmount(amount);
    const inv = await this.gateway.capture(user.id, amount);
    return db.invoices.insert(inv);
  }

  refund = async (id: string) => {
    return this.gateway.refund(id);
  };
}

export const validateAmount = (amount: number): void => {
  if (amount <= 0) throw new RangeError('amount must be positive');
};

function internalHelper() {
  return new BillingService(makeGateway());
}
export { internalHelper as helper, internalHelper };
`;

  const r = extractSymbols('src/billing/service.ts', src);

  it('uses the AST parser and extracts imports', () => {
    expect(r.parser).toBe('typescript-ast');
    expect(r.imports).toEqual(expect.arrayContaining(['./db', '../models/user.js', 'lodash']));
    expect(r.docComment).toContain('Billing service');
  });

  it('extracts classes, methods, arrow functions with qualified names and ranges', () => {
    const byName = Object.fromEntries(r.symbols.map((s) => [s.qualifiedName, s]));
    expect(byName['BillingService']).toMatchObject({ kind: 'class', exported: true, startLine: 10 });
    expect(byName['BillingService.charge']).toMatchObject({ kind: 'method', startLine: 13, endLine: 17 });
    expect(byName['BillingService.charge']!.signature).toBe('async charge(user: User, amount: number): Promise<Invoice>');
    expect(byName['BillingService.refund']).toMatchObject({ kind: 'method' });
    expect(byName['validateAmount']).toMatchObject({ kind: 'function', exported: true });
    expect(byName['Invoice']).toMatchObject({ kind: 'interface', exported: true });
    expect(byName['internalHelper']).toMatchObject({ kind: 'function', exported: true });
  });

  it('records call sites attributed to the enclosing symbol', () => {
    expect(r.calls).toEqual(
      expect.arrayContaining([
        { caller: 'BillingService.charge', callee: 'validateAmount', line: 14 },
        { caller: 'BillingService.charge', callee: 'capture', line: 15 },
        { caller: 'internalHelper', callee: 'BillingService', line: 29 },
        { caller: 'internalHelper', callee: 'makeGateway', line: 29 },
      ]),
    );
    expect(r.exports).toEqual(expect.arrayContaining(['Invoice', 'BillingService', 'validateAmount', 'helper', 'internalHelper']));
  });

  it('finds the innermost enclosing symbol for a line', () => {
    expect(enclosingSymbol(r.symbols, 15)?.qualifiedName).toBe('BillingService.charge');
    expect(enclosingSymbol(r.symbols, 11)?.qualifiedName).toBe('BillingService.constructor');
  });
});

describe('regex extractor fallbacks', () => {
  it('handles Python classes, methods, imports and calls', () => {
    const py = `"""Order processing."""
from .models import Order
import os, json

class OrderService:
    def __init__(self, repo):
        self.repo = repo

    def place(self, order_id: str,
              qty: int) -> Order:
        order = self.repo.get(order_id)
        validate(order, qty)
        return order

def _private():
    pass
`;
    const r = extractSymbols('app/orders.py', py);
    expect(r.parser).toBe('regex');
    expect(r.imports).toEqual(['.models', 'os', 'json']);
    const place = r.symbols.find((s) => s.name === 'place')!;
    expect(place).toMatchObject({ qualifiedName: 'OrderService.place', kind: 'method', startLine: 9, endLine: 13 });
    expect(r.symbols.find((s) => s.name === 'OrderService')).toMatchObject({ startLine: 5, endLine: 13 });
    expect(r.calls).toEqual(expect.arrayContaining([{ caller: 'OrderService.place', callee: 'validate', line: 12 }]));
    expect(r.exports).toEqual(['OrderService']);
  });

  it('handles Go functions, methods with receivers and import blocks', () => {
    const go = `package store

import (
	"context"
	db "github.com/acme/app/internal/db"
)

type Store struct {
	pool *db.Pool
}

func (s *Store) Get(ctx context.Context, id string) (*Item, error) {
	row := s.pool.QueryRow(ctx, "select { from items", id)
	return scanItem(row)
}

func scanItem(r Row) (*Item, error) {
	return nil, nil
}
`;
    const r = extractSymbols('internal/store/store.go', go);
    expect(r.imports).toEqual(expect.arrayContaining(['context', 'github.com/acme/app/internal/db']));
    expect(r.symbols.find((s) => s.name === 'Get')).toMatchObject({ qualifiedName: 'Store.Get', kind: 'method', startLine: 12, endLine: 15, exported: true });
    expect(r.symbols.find((s) => s.name === 'scanItem')).toMatchObject({ exported: false, startLine: 17, endLine: 19 });
    expect(r.calls).toEqual(expect.arrayContaining([{ caller: 'Store.Get', callee: 'scanItem', line: 14 }]));
  });

  it('handles Java classes and methods', () => {
    const java = `package com.acme.billing;

import com.acme.billing.model.Invoice;

public class InvoiceService {
    private final Repo repo;

    public Invoice create(String customerId,
                          long cents) throws BillingException {
        Invoice inv = new Invoice(customerId, cents);
        return repo.save(inv);
    }
}
`;
    const r = extractSymbols('src/main/java/com/acme/billing/InvoiceService.java', java);
    expect(r.imports).toEqual(['com.acme.billing.model.Invoice']);
    expect(r.symbols.find((s) => s.name === 'create')).toMatchObject({ qualifiedName: 'InvoiceService.create', startLine: 8, endLine: 12 });
    expect(r.symbols.some((s) => s.name === 'repo')).toBe(false);
  });
});

describe('definition names that collide with call keywords', () => {
  it('keeps Python/Go functions named like keywords (list, select, print)', () => {
    const py = 'class Repo:\n    def list(self):\n        return self.rows\n\ndef print(x):\n    pass\n';
    expect(extractSymbols('repo.py', py).symbols.map((s) => s.qualifiedName)).toEqual(['Repo', 'Repo.list', 'print']);
    const go = 'package q\n\nfunc select(rows []Row) []Row {\n\treturn rows\n}\n';
    expect(extractSymbols('q.go', go).symbols.map((s) => s.name)).toEqual(['select']);
  });
});
