import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBlogPostSchema, updateBlogPostSchema } from '../src/validators/blog.validator.js';

const post = {
  title: 'A blog post',
  slug: 'a-blog-post',
  content: 'Blog content',
};

test('blog create and update requests accept non-negative integer sortOrder', () => {
  assert.equal(createBlogPostSchema.safeParse({ ...post, sortOrder: 4 }).success, true);
  assert.equal(updateBlogPostSchema.safeParse({ sortOrder: 4 }).success, true);
  assert.equal(createBlogPostSchema.safeParse({ ...post }).success, true);
});

test('blog sortOrder rejects negative and fractional values', () => {
  assert.equal(createBlogPostSchema.safeParse({ ...post, sortOrder: -1 }).success, false);
  assert.equal(updateBlogPostSchema.safeParse({ sortOrder: 1.5 }).success, false);
});
