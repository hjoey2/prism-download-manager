import { describe, expect, it } from 'vitest';
import {
  type PageMediaItem,
  canonicalPageMediaUrl,
  dedupePageItems,
  largestFromSrcset,
  pageFolderLabel,
} from '../src/shared/page-scan';

describe('canonicalPageMediaUrl', () => {
  it('strips fragments and byte-range query parameters', () => {
    expect(canonicalPageMediaUrl('https://cdn.example.com/v.mp4#t=10')).toBe('https://cdn.example.com/v.mp4');
    expect(canonicalPageMediaUrl('https://cdn.example.com/v.mp4?range=0-100&token=abc&_=123')).toBe(
      'https://cdn.example.com/v.mp4?token=abc',
    );
  });
});

describe('largestFromSrcset', () => {
  it('selects the widest or highest-density candidate', () => {
    expect(largestFromSrcset('a.jpg 320w, b.jpg 1280w, c.jpg 640w')).toBe('b.jpg');
    expect(largestFromSrcset('a.jpg 1x, b.jpg 2x, c.jpg 1.5x')).toBe('b.jpg');
    expect(largestFromSrcset('')).toBeNull();
    expect(largestFromSrcset(null)).toBeNull();
  });
});

describe('dedupePageItems', () => {
  it('de-duplicates by canonical URL and merges richer metadata', () => {
    const domItem: PageMediaItem = {
      key: 'dom',
      url: 'https://cdn.example.com/video.mp4#t=5',
      kind: 'video',
      source: 'dom',
      streamKind: 'direct',
      name: 'video.mp4',
      thumbnail: 'https://cdn.example.com/poster.jpg',
      text: 'Sample Video',
    };
    const sniffedItem: PageMediaItem = {
      key: 'sniffed',
      url: 'https://cdn.example.com/video.mp4?range=0-65535',
      kind: 'video',
      source: 'sniffed',
      streamKind: 'direct',
      name: 'video.mp4',
      size: 1024 * 1024,
      quality: '1080p',
      mime: 'video/mp4',
      headers: { Referer: 'https://example.com/' },
    };
    const otherImage: PageMediaItem = {
      key: 'img',
      url: 'https://cdn.example.com/photo.jpg',
      kind: 'image',
      source: 'dom',
      name: 'photo.jpg',
      thumbnail: 'https://cdn.example.com/photo.jpg',
    };

    const result = dedupePageItems([domItem, sniffedItem, otherImage]);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      source: 'sniffed',
      size: 1024 * 1024,
      quality: '1080p',
      mime: 'video/mp4',
      thumbnail: 'https://cdn.example.com/poster.jpg',
      text: 'Sample Video',
      headers: { Referer: 'https://example.com/' },
    });
    expect(result[1]!.url).toBe('https://cdn.example.com/photo.jpg');
  });
});

describe('pageFolderLabel', () => {
  it('uses trimmed title or falls back to hostname', () => {
    expect(pageFolderLabel('  My   Gallery  ', 'https://example.com/p')).toBe('My Gallery');
    expect(pageFolderLabel('', 'https://photos.example.com/album')).toBe('photos.example.com');
    expect(pageFolderLabel('   ', 'not a url')).toBe('page');
  });
});
