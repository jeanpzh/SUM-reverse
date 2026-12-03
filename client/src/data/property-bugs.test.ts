/**
 * Property-based tests turning every historical client bugfix commit into universal fast-check properties.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'
import { computeWeekDayLayout } from './planningWeekLayout.ts'
import { getTourArrowKeyRequest, getTourStepTransition } from '../components/ui/tourNavigation.ts'
import {
  calculatePresentedSections,
  filterAcademicResources,
  formatAcademicDuration,
  formatAcademicMinute,
  normalizeAcademicSearch,
} from './academicScheduling.ts'

// @bugfix 79d8be7 (WV-1..WV-4) & 36ab118 — Week view lane coloring & permutation determinism
test('@bugfix 79d8be7/36ab118: computeWeekDayLayout separates all overlapping blocks, bounds widths, and is permutation-invariant', () => {
  const itemArb = fc.record({
    startMinute: fc.integer({ min: 480, max: 1260 }),
    duration: fc.integer({ min: 30, max: 240 }),
  }).map(({ startMinute, duration }) => ({
    startMinute,
    endMinute: Math.min(1320, startMinute + duration),
  })).filter((item) => item.startMinute < item.endMinute)

  fc.assert(
    fc.property(fc.array(itemArb, { minLength: 0, maxLength: 25 }), (raw) => {
      const items = raw.map((r, idx) => ({ id: `blk-${idx}`, ...r }))
      const layout = computeWeekDayLayout(items)
      assert.equal(layout.size, items.length)

      // Every block sits cleanly inside [0, 100]% with valid lane
      for (const item of items) {
        const entry = layout.get(item.id)!
        assert.ok(entry.lane >= 0 && entry.lane < entry.totalLanes)
        assert.ok(entry.leftPercent >= 0 && entry.widthPercent > 0)
        assert.ok(entry.leftPercent + entry.widthPercent <= 100.0001)
      }

      // No two overlapping blocks ever share the same lane
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          const a = items[i]!, b = items[j]!
          const overlaps = Math.max(a.startMinute, b.startMinute) < Math.min(a.endMinute, b.endMinute)
          if (overlaps) {
            assert.notEqual(layout.get(a.id)!.lane, layout.get(b.id)!.lane)
          }
        }
      }

      // Permutation invariance: reversing input produces identical layout map
      const reversedLayout = computeWeekDayLayout([...items].reverse())
      for (const item of items) {
        assert.deepEqual(reversedLayout.get(item.id), layout.get(item.id))
      }
    }),
    { numRuns: 150 },
  )
})

// @bugfix f079cdf & efffdeb — Controlled tour navigation & arrow keys
test('@bugfix f079cdf/efffdeb: getTourStepTransition clamps to [0, total] and getTourArrowKeyRequest respects LTR/RTL', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 20 }),
      fc.integer({ min: -10, max: 30 }),
      fc.integer({ min: 1, max: 20 }),
      (current, requested, total) => {
        const t = getTourStepTransition(current, requested, total)
        assert.equal(t.previousValue, current)
        assert.ok(t.value >= 0 && t.value <= total)
        assert.equal(t.complete, t.value === total)
      },
    ),
    { numRuns: 150 },
  )

  fc.assert(
    fc.property(
      fc.constantFrom('ArrowRight', 'ArrowLeft', 'Enter', 'Escape', 'Tab', 'a'),
      fc.constantFrom<'ltr' | 'rtl'>('ltr', 'rtl'),
      fc.integer({ min: 0, max: 20 }),
      (key, dir, current) => {
        const req = getTourArrowKeyRequest(key, dir, current)
        if (key !== 'ArrowRight' && key !== 'ArrowLeft') {
          assert.equal(req, null)
          return
        }
        const forward = (key === 'ArrowRight') === (dir !== 'rtl')
        if (forward) assert.equal(req, current + 1)
        else assert.equal(req, current > 0 ? current - 1 : null)
      },
    ),
    { numRuns: 150 },
  )
})

// @bugfix ab21d8b & 4e6acae & 36ab118 — Time formatting, section calculation, and accent-insensitive search
test('@bugfix ab21d8b/36ab118: formatAcademicMinute/Duration and calculatePresentedSections stay well-formed across all valid inputs', () => {
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 1439 }), (minute) => {
      const formatted = formatAcademicMinute(minute)
      assert.match(formatted, /^\d{2}:\d{2}$/)
      assert.ok(!formatted.startsWith('24:'))
    }),
    { numRuns: 150 },
  )

  fc.assert(
    fc.property(fc.integer({ min: 1, max: 1440 }), (dur) => {
      const formatted = formatAcademicDuration(dur)
      assert.ok(formatted.length > 0)
    }),
    { numRuns: 100 },
  )

  fc.assert(
    fc.property(fc.integer({ min: 0, max: 5000 }), fc.integer({ min: 1, max: 500 }), (demand, cap) => {
      const sections = calculatePresentedSections(String(demand), String(cap))
      assert.equal(sections, Math.ceil(demand / cap))
    }),
    { numRuns: 150 },
  )
})

// @bugfix c4bdce2 & 79d8be7 (WV-4) — Accent/case-insensitive search idempotence & subset property
test('@bugfix c4bdce2/79d8be7: normalizeAcademicSearch is idempotent and filterAcademicResources always returns a subset', () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          id: fc.string({ minLength: 1, maxLength: 12 }),
          name: fc.string({ minLength: 1, maxLength: 30 }),
        }),
        { minLength: 0, maxLength: 20 },
      ),
      fc.string({ minLength: 0, maxLength: 20 }),
      (resources, query) => {
        const norm = normalizeAcademicSearch(query)
        assert.equal(normalizeAcademicSearch(norm), norm)
        const filtered = filterAcademicResources(resources, query)
        assert.ok(filtered.length <= resources.length)
        if (!norm) assert.equal(filtered.length, resources.length)
        // Searching for any resource's own name must include that resource
        for (const r of resources.slice(0, 3)) {
          if (normalizeAcademicSearch(r.name)) {
            assert.ok(filterAcademicResources(resources, r.name).some((hit) => hit.id === r.id))
          }
        }
      },
    ),
    { numRuns: 120 },
  )
})
