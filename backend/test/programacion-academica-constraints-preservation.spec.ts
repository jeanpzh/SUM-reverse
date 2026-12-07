import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DemoProposalService } from '../src/programacion-academica/demo-proposal.service.js'
import { SavedDraftService } from '../src/programacion-academica/saved-draft.service.js'
import {
  ACADEMIC_REVISION,
  subtractAcademicIntervals,
  type AcademicRequest,
  type AcademicWorkspace,
} from '../../shared/programacion-academica-api.mjs'

describe('Programación Académica: course window constraints and assignment preservation', () => {
  it('enforces demand.windowConstraint, preserves valid assignments when restricting teacher availability, and keeps draft retention canonical', () => {
    const service = new DemoProposalService()
    const catalog = service.getCatalog()
    const selectedCourses = catalog.courses.slice(0, 4)
    const courseIds = new Set(selectedCourses.map((c) => c.courseId))
    const teachers = catalog.teachers
      .filter((t) => t.courseIds.some((id) => courseIds.has(id)))
      .slice(0, 8)
      .map((t) => ({
        ...t,
        availability: [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 480, endMinute: 1320 })),
      }))
    const rooms = catalog.rooms.map((r) => ({
      ...r,
      availability: [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 480, endMinute: 1320 })),
    }))

    const baseRequest: AcademicRequest = {
      revision: ACADEMIC_REVISION,
      demands: selectedCourses.map((c) => ({
        courseId: c.courseId,
        estimatedDemand: 40,
        targetCapacity: 45,
        deliveryMode: 'continuous',
      })),
      resources: { teachers, rooms },
      allocationPolicy: 'preferences',
    }

    const initial = service.createProposal(baseRequest)
    expect(initial.assignments.length).toBeGreaterThan(0)

    const target = initial.assignments[0]!
    const targetCourse = selectedCourses.find((c) => c.courseId !== target.courseId) ?? selectedCourses[0]!
    const blocked = [{ day: target.day, startMinute: 480, endMinute: 1320 }]
    const updatedResources = {
      teachers: teachers.map((t) => (
        t.id === target.teacherId
          ? { ...t, availability: subtractAcademicIntervals(t.availability, blocked) }
          : t
      )),
      rooms,
    }

    const constrainedDemands = baseRequest.demands.map((d) => (
      d.courseId === targetCourse.courseId
        ? { ...d, windowConstraint: { allowedDays: [2, 4], minStartMinute: 480, maxEndMinute: 780 } }
        : d
    ))

    const reoptRequest: AcademicRequest = {
      ...baseRequest,
      demands: constrainedDemands,
      resources: updatedResources,
      preserveExistingAssignments: true,
      existingAssignments: initial.assignments.map(({ sessionId, sectionId, teacherId, roomId, day, startMinute, endMinute }) => ({
        sessionId, sectionId, teacherId, roomId, day, startMinute, endMinute,
      })),
    }

    const reopt = service.createProposal(reoptRequest)
    expect(reopt.assignments.length).toBeGreaterThan(0)

    for (const a of reopt.assignments) {
      if (a.teacherId === target.teacherId) {
        expect(a.day).not.toBe(target.day)
      }
      if (a.courseId === targetCourse.courseId) {
        expect([2, 4]).toContain(a.day)
        expect(a.startMinute).toBeGreaterThanOrEqual(480)
        expect(a.endMinute).toBeLessThanOrEqual(780)
      }
    }

    const bySecInitial = new Map<string, string>()
    for (const sec of initial.sections) {
      const sig = initial.assignments
        .filter((a) => a.sectionId === sec.sectionId)
        .map((a) => `${a.sessionId}:${a.teacherId}:${a.roomId}:${a.day}:${a.startMinute}-${a.endMinute}`)
        .sort()
        .join('|')
      if (sig) bySecInitial.set(sec.sectionId, sig)
    }
    for (const [secId, beforeSig] of bySecInitial) {
      const sec = initial.sections.find((s) => s.sectionId === secId)!
      const hadBlockedTeacher = initial.assignments.some((a) => a.sectionId === secId && a.teacherId === target.teacherId)
      if (hadBlockedTeacher || sec.courseId === targetCourse.courseId) continue
      const afterSig = reopt.assignments
        .filter((a) => a.sectionId === secId)
        .map((a) => `${a.sessionId}:${a.teacherId}:${a.roomId}:${a.day}:${a.startMinute}-${a.endMinute}`)
        .sort()
        .join('|')
      expect(afterSig).toBe(beforeSig)
    }

    const cleanWorkspace: AcademicWorkspace = {
      schoolId: 'SISTEMAS',
      academicPeriod: '2027-I',
      request: {
        ...baseRequest,
        demands: constrainedDemands,
        resources: updatedResources,
      },
      demandSourceId: 'existing-regular-v1',
      demandBaseRequest: null,
    }
    const retention = service.captureDraftRetention(reopt.proposalId, reopt.editVersion ?? 0, cleanWorkspace)
    expect(retention.request.preserveExistingAssignments).toBeUndefined()
    expect(retention.request.existingAssignments).toBeUndefined()
  })

  it('resolves batch teacher review observations while preserving conforming teachers conformity status across draft save', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sum-review-batch-'))
    const prevDir = process.env.SUM_ACADEMIC_DRAFT_DIR
    process.env.SUM_ACADEMIC_DRAFT_DIR = dir
    try {
      const proposals = new DemoProposalService()
      const drafts = new SavedDraftService(proposals)
      const catalog = proposals.getCatalog()
      const selectedCourses = catalog.courses.slice(0, 4)
      const courseIds = new Set(selectedCourses.map((c) => c.courseId))
      const teachers = catalog.teachers
        .filter((t) => t.courseIds.some((id) => courseIds.has(id)))
        .slice(0, 12)
        .map((t) => ({
          ...t,
          maxWeeklyMinutes: 1200,
          availability: [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 480, endMinute: 1320 })),
        }))
      const rooms = catalog.rooms.map((r) => ({
        ...r,
        availability: [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 480, endMinute: 1320 })),
      }))

      const baseRequest: AcademicRequest = {
        revision: ACADEMIC_REVISION,
        demands: selectedCourses.map((c) => ({
          courseId: c.courseId,
          estimatedDemand: 40,
          targetCapacity: 45,
          deliveryMode: 'continuous',
        })),
        resources: { teachers, rooms },
        allocationPolicy: 'preferences',
      }
      const initial = proposals.createProposal(baseRequest)
      expect(initial.status).toBe('complete')

      const workspace: AcademicWorkspace = {
        schoolId: 'SISTEMAS',
        academicPeriod: '2027-I',
        request: { ...baseRequest, resources: { teachers, rooms } },
        demandSourceId: 'existing-regular-v1',
        demandBaseRequest: null,
      }
      const saved1 = await drafts.save({
        id: null,
        expectedVersion: null,
        title: 'Borrador Revisión Lote',
        state: 'ready-for-review',
        configuration: workspace,
        proposalId: initial.proposalId,
        proposalEditVersion: initial.editVersion ?? 0,
      })
      const submitted = (await drafts.submitReview(saved1.id, { expectedVersion: saved1.version })).draft
      const reviewTeachers = submitted.review!.teachers
      expect(reviewTeachers.length).toBeGreaterThanOrEqual(2)

      const observedTeacher = reviewTeachers[0]!
      const conformingTeachers = reviewTeachers.slice(1)
      let currentDraft = submitted
      for (const ct of conformingTeachers) {
        currentDraft = (await drafts.decideReview(currentDraft.id, {
          expectedVersion: currentDraft.version,
          round: currentDraft.review!.round,
          teacherId: ct.teacherId,
          decision: 'conformity',
          observation: '',
        })).draft
      }
      currentDraft = (await drafts.decideReview(currentDraft.id, {
        expectedVersion: currentDraft.version,
        round: currentDraft.review!.round,
        teacherId: observedTeacher.teacherId,
        decision: 'changes-requested',
        observation: 'No puedo en el día actualmente asignado.',
      })).draft

      const obsAssignment = initial.assignments.find((a) => a.teacherId === observedTeacher.teacherId)!
      const nextTeachers = teachers.map((t) => (
        t.id === observedTeacher.teacherId
          ? { ...t, availability: subtractAcademicIntervals(t.availability, [{ day: obsAssignment.day, startMinute: 480, endMinute: 1320 }]) }
          : t
      ))
      const nextProposal = proposals.createProposal({
        ...baseRequest,
        resources: { teachers: nextTeachers, rooms },
        preserveExistingAssignments: true,
        priorityPreserveTeacherIds: conformingTeachers.map((t) => t.teacherId),
        existingAssignments: initial.assignments.map(({ sessionId, sectionId, teacherId, roomId, day, startMinute, endMinute }) => ({
          sessionId, sectionId, teacherId, roomId, day, startMinute, endMinute,
        })),
      })
      expect(nextProposal.status).toBe('complete')
      expect(nextProposal.assignments.some((a) => a.teacherId === observedTeacher.teacherId && a.day === obsAssignment.day)).toBe(false)

      const savedAfter = await drafts.save({
        id: currentDraft.id,
        expectedVersion: currentDraft.version,
        title: currentDraft.title,
        state: 'draft',
        configuration: {
          ...workspace,
          request: { ...baseRequest, resources: { teachers: nextTeachers, rooms } },
        },
        proposalId: nextProposal.proposalId,
        proposalEditVersion: nextProposal.editVersion ?? 0,
      })

      for (const ct of conformingTeachers) {
        const afterRow = savedAfter.review!.teachers.find((t) => t.teacherId === ct.teacherId)
        expect(afterRow?.status).toBe('conformity')
      }
      const afterObserved = savedAfter.review!.teachers.find((t) => t.teacherId === observedTeacher.teacherId)
      expect(afterObserved?.status).toBe('outdated')
    } finally {
      if (prevDir === undefined) delete process.env.SUM_ACADEMIC_DRAFT_DIR
      else process.env.SUM_ACADEMIC_DRAFT_DIR = prevDir
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
