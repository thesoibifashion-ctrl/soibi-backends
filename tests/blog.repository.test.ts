import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pool } from '../src/database/pool.js';
import { createBlogPost, findAllBlogPosts, findPublishedBlogPosts, updateBlogPost } from '../src/repositories/blog.repository.js';

test('blog repository persists and returns sortOrder on create and update', async () => {
  const testPool = pool as unknown as {
    query: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  };
  const originalQuery = testPool.query;
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  testPool.query = async (sql, values = []) => {
    statements.push({ sql, values });
    const sortOrder = sql.startsWith('INSERT') ? values[7] : values[0];
    return { rows: [{
      id: 'post-id', title: 'A post', slug: 'a-post', excerpt: null,
      content: 'Content', cover_image_url: null, status: 'draft',
      published_at: null, sort_order: sortOrder, created_at: new Date(), updated_at: new Date(),
    }] };
  };

  try {
    const created = await createBlogPost({ title: 'A post', slug: 'a-post', content: 'Content', sortOrder: 6 });
    assert.equal(created.sortOrder, 6);
    assert.match(statements[0]?.sql ?? '', /published_at, sort_order\)/);
    assert.equal(statements[0]?.values[7], 6);

    const updated = await updateBlogPost('post-id', { sortOrder: 9 });
    assert.equal(updated?.sortOrder, 9);
    assert.match(statements[1]?.sql ?? '', /sort_order = \$1/);
    assert.deepEqual(statements[1]?.values, [9, 'post-id']);
  } finally {
    testPool.query = originalQuery;
  }
});

test('public and admin blog listings order by sort_order then creation time in SQL', async () => {
  const testPool = pool as unknown as {
    query: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  };
  const originalQuery = testPool.query;
  const statements: string[] = [];
  testPool.query = async (sql) => {
    statements.push(sql);
    return { rows: [] };
  };

  try {
    await findPublishedBlogPosts();
    await findAllBlogPosts();
    assert.match(statements[0] ?? '', /WHERE status = 'published' ORDER BY sort_order ASC, created_at ASC/);
    assert.match(statements[1] ?? '', /FROM blog_posts ORDER BY sort_order ASC, created_at ASC/);
  } finally {
    testPool.query = originalQuery;
  }
});
