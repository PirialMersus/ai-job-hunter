import { extractPublicContactsFromVacancy } from './contactExtractor.js';
import { computeJobContentHash, computeJobDedupeHash, normalizeJobUrl } from './deduplicator.js';
import { evaluateVacancyPreFilter } from './preFilter.js';
import { assessHiringLocation } from './hiringLocation.js';
import { CORE_CANDIDATE_PROFILE } from '../domain/candidateProfile.js';
import type { JobSourceAdapter } from '../domain/interfaces.js';
import type { SuppressedPattern } from '../domain/types.js';
import type { D1JobRepository } from '../worker/d1Repository.js';

export interface SourceErrorRecord {
  sourceId: string;
  sourceName: string;
  errorMessage: string;
}

export interface PersistenceErrorRecord {
  sourceId: string;
  jobUrl: string;
  errorMessage: string;
}

export interface CollectionRunSummary {
  sourcesAttempted: number;
  sourcesSucceeded: number;
  sourcesFailed: number;
  totalDiscovered: number;
  totalAccepted: number;
  totalInserted: number;
  totalUpdated: number;
  totalRejectedPrefilter: number;
  sourceErrors: SourceErrorRecord[];
  persistenceErrors: PersistenceErrorRecord[];
}

export async function collectJobsFromSources(
  sources: readonly JobSourceAdapter[],
  repository: D1JobRepository,
  suppressedPatternsOverride?: readonly SuppressedPattern[]
): Promise<CollectionRunSummary> {
  const summary: CollectionRunSummary = {
    sourcesAttempted: sources.length,
    sourcesSucceeded: 0,
    sourcesFailed: 0,
    totalDiscovered: 0,
    totalAccepted: 0,
    totalInserted: 0,
    totalUpdated: 0,
    totalRejectedPrefilter: 0,
    sourceErrors: [],
    persistenceErrors: []
  };

  const suppressedPatterns =
    suppressedPatternsOverride ?? (await repository.getActiveSuppressedPatterns());

  for (const source of sources) {
    try {
      await repository.ensureSourceRegistered({
        id: source.sourceId,
        name: source.sourceName,
        sourceType: source.sourceType,
        endpointOrToken: source.sourceId
      });

      const discoveredJobs = await source.fetchLatestJobs();
      summary.totalDiscovered += discoveredJobs.length;

      for (const job of discoveredJobs) {
        const canonicalUrl = normalizeJobUrl(job.originalUrl);
        const dedupeHash = computeJobDedupeHash(job.company, job.title, canonicalUrl);
        const contentHash = computeJobContentHash({
          title: job.title,
          company: job.company,
          rawDescription: job.rawDescription,
          location: job.location,
          salaryTextHint: job.salaryTextHint
        });
        const decision = evaluateVacancyPreFilter(job, suppressedPatterns);

        if (!decision.accepted) {
          if (assessHiringLocation(job, CORE_CANDIDATE_PROFILE.locationCountry).status === 'not_eligible') {
            await repository.updateBlockedHiringLocation({ userId: 'primary', dedupeHash, job });
          }
          summary.totalRejectedPrefilter += 1;
          continue;
        }

        summary.totalAccepted += 1;
        const contacts = extractPublicContactsFromVacancy(job.rawDescription, canonicalUrl);

        try {
          const upsertResult = await repository.upsertJobFromDiscovery({
            dedupeHash,
            canonicalUrl,
            contentHash,
            job,
            priority: decision.priority,
            matchedCategoryLabel: decision.matchedCategoryLabel,
            prefilterScore: decision.prefilterScore,
            contacts
          });

          if (upsertResult.isNew) {
            summary.totalInserted += 1;
          } else {
            summary.totalUpdated += 1;
          }
        } catch (persistenceError) {
          const errorMessage =
            persistenceError instanceof Error ? persistenceError.message : String(persistenceError);
          summary.persistenceErrors.push({
            sourceId: source.sourceId,
            jobUrl: canonicalUrl,
            errorMessage
          });
        }
      }

      await repository.recordSourceRunSuccess(source.sourceId);
      summary.sourcesSucceeded += 1;
    } catch (sourceError) {
      const errorMessage =
        sourceError instanceof Error ? sourceError.message : String(sourceError);
      summary.sourcesFailed += 1;
      summary.sourceErrors.push({
        sourceId: source.sourceId,
        sourceName: source.sourceName,
        errorMessage
      });

      try {
        await repository.recordSourceRunFailure(source.sourceId, errorMessage);
      } catch {
        continue;
      }
    }
  }

  return summary;
}
