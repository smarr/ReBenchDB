import { mkdirSync } from 'node:fs';
// eslint-disable-next-line max-len
import { ChartJSNodeCanvas } from '../../vendored/chartjs-node-canvas/src/index.js';

import {
  ComparisonStatistics,
  ComparisonStatsWithUnit,
  calculateChangeStatistics,
  calculateChangeStatisticsForFirstAsBaseline,
  calculateSummaryOfChangeSummaries,
  median,
  normalize
} from '../../shared/stats.js';
import type {
  CriterionData,
  MeasurementData,
  Measurements,
  ProcessedResult,
  RevisionComparison,
  RevisionData,
  TrialDetails
} from '../db/types.js';
import {
  AllStats,
  ByExeSuiteComparison,
  BySuiteComparison,
  CompareNavPartial,
  CompareStatsRow,
  CompareStatsTable,
  CompareViewWithData,
  MissingBenchmark
} from '../../shared/view-types.js';
import {
  calculateInlinePlotHeight,
  createCanvas,
  renderInlinePlot,
  renderOverviewPlot,
  renderOverviewPlots
} from './charts.js';
import {
  rebenchVersion,
  siteConfig,
  yieldToEventLoopPeriodically
} from '../util.js';
import { siteAesthetics } from '../../shared/aesthetics.js';

import { collateMeasurements } from './db-data.js';
import { HasProfile } from '../db/has-profile.js';
import {
  environmentsOf,
  summarizeEnvironments,
  toEnvironmentTable
} from './environment-summary.js';
import { assert } from '../../backend/logging.js';
import { getBenchmarkArgumentsAsNamePart } from '../../shared/helpers.js';
import type { ValuesPossiblyMissing } from '../../shared/api.js';

export function compareStringOrNull(
  a: string | null,
  b: string | null
): number {
  if (a === null && b === null) {
    return 0;
  }
  if (a === null) {
    return -1;
  }
  if (b === null) {
    return 1;
  }
  return a.localeCompare(b);
}

/**
 * Comparator function to sort measurements so that we can calculate
 * change statistics doing a single pass over the measurements array
 * by pairing up measurements so that always the first the baseline
 * and then the change comes in the list.
 */
export function compareToSortForSinglePassChangeStats(
  a: Measurements,
  b: Measurements
): number {
  let r = compareToSortForSinglePassChangeStatsNonStrict(a, b);
  if (r !== 0) {
    return r;
  }

  // the baseline needs to come before the change, even if the cmdline
  // or other details, e.g. warmup, changed and resulted in different runIds
  r = a.commitId.localeCompare(b.commitId);
  if (r !== 0) {
    return r;
  }

  // still compare the runId, to get a stable ordering
  return a.runId - b.runId;
}

export function compareToSortForSinglePassChangeStatsNonStrict(
  a: Measurements,
  b: Measurements
): number {
  let r = a.envId - b.envId;
  if (r !== 0) {
    return r;
  }

  r = compareStringOrNull(a.runSettings.varValue, b.runSettings.varValue);
  if (r !== 0) {
    return r;
  }

  r = compareStringOrNull(a.runSettings.cores, b.runSettings.cores);
  if (r !== 0) {
    return r;
  }

  r = compareStringOrNull(a.runSettings.inputSize, b.runSettings.inputSize);
  if (r !== 0) {
    return r;
  }

  r = compareStringOrNull(a.runSettings.extraArgs, b.runSettings.extraArgs);
  if (r !== 0) {
    return r;
  }

  return a.criterion.name.localeCompare(b.criterion.name);
}

export function getCommitOffsetsInSortedMeasurements(
  baseCommitId: string,
  changeCommitId: string
): { baseOffset: number; changeOffset: number } {
  const cmp = baseCommitId.localeCompare(changeCommitId);
  if (cmp === 0) {
    throw new Error('base and change are the same');
  }
  const baseCommitIdIsFirst = cmp < 0;

  return {
    baseOffset: baseCommitIdIsFirst ? 0 : 1,
    changeOffset: baseCommitIdIsFirst ? 1 : 0
  };
}

export interface ResultsByBenchmark {
  benchmarks: Map<string, ProcessedResult>;
  criteria: Record<string, CriterionData>;
}

export type ResultsBySuiteBenchmark = Map<string, ResultsByBenchmark>;
export type ResultsByExeSuiteBenchmark = Map<string, ResultsBySuiteBenchmark>;

export interface AllResultsByBenchmark {
  benchmarks: Map<string, ProcessedResult[]>; // list of results for each exe
  criteria: Record<string, CriterionData>;
}

export type AcrossExesBySuite = Map<string, AllResultsByBenchmark>;

let inlinePlotCanvas: ChartJSNodeCanvas | null = null;

export function getDataNormalizedToBaselineMedian(
  base: string,
  change: string,
  sortedBase: number[],
  sortedChange: number[]
): ChangeData {
  const baseM = median(sortedBase);
  const data: ChangeData = {
    labels: [base, change],
    data: [normalize(sortedBase, baseM), normalize(sortedChange, baseM)]
  };
  return data;
}

export function getDataSeriesNormalizedToBaselineMedian(
  exeNames: string[],
  sorted: number[][]
): ChangeData {
  const baseM = median(sorted[0]);
  const data: ChangeData = {
    labels: exeNames,
    data: sorted.map((s) => normalize(s, baseM))
  };
  return data;
}

function assertBasicPropertiesOfSortedMeasurements(
  bench: ProcessedResult,
  baseOffset: number,
  changeOffset: number
) {
  if (bench.measurements.length === 0) {
    return;
  }

  if (bench.measurements.length % 2 !== 0 && bench.measurements.length <= 0) {
    throw new Error(
      'measurements.length must be even and >0, ' +
        'because we expect pairs of measurements from baseline and change,' +
        `but has length ${bench.measurements.length} ` +
        `for ${bench.bench}, ${bench.exe}, ${bench.suite}`
    );
  }

  if (
    (baseOffset === 0 || changeOffset === 0) &&
    baseOffset + changeOffset !== 1
  ) {
    throw new Error(
      'baseOffset and changeOffset must be 0 and 1, or 1 and 0, but are ' +
        `${baseOffset} and ${changeOffset} for ` +
        `${bench.bench}, ${bench.exe}, ${bench.suite}`
    );
  }

  if (bench.measurements[0].commitId === bench.measurements[1].commitId) {
    throw new Error(
      'base and change are the same for ' +
        `${bench.bench}, ${bench.exe}, ${bench.suite}. ` +
        `The are expected to be different, ` +
        `but both are ${bench.measurements[0].commitId}`
    );
  }
}

function addOrGetCompareStatsRow(
  variants: Map<string, CompareStatsRow>,
  countsAndMissing: VariantCountAndMissing | null,
  measurements: Measurements,
  bench: ProcessedResult,
  hasProfiles: HasProfile | null
): CompareStatsRow {
  const b = bench.bench;
  const e = bench.exe;
  const s = bench.suite;

  // only these will vary between different sets of measurements
  const v = measurements.runSettings.varValue || undefined;
  const c = measurements.runSettings.cores || undefined;
  const i = measurements.runSettings.inputSize || undefined;
  const ea = measurements.runSettings.extraArgs || undefined;
  const envId = measurements.envId;

  const key = `${v || ''}-${c || ''}-${i || ''}-${ea || ''}-${envId}`;

  let row = variants.get(key);
  if (row === undefined) {
    const benchId = { b, e, s, v, c, i, ea };
    const hasProfile = hasProfiles
      ? hasProfiles.has(measurements.runSettings.cmdline)
      : false;

    row = {
      benchId,
      details: {
        cmdline: measurements.runSettings.simplifiedCmdline,
        envId,
        runId: measurements.runId,
        profiles: hasProfile,
        hasWarmup: false,
        numV: countsAndMissing === null ? 0 : countsAndMissing.numV,
        numC: countsAndMissing === null ? 0 : countsAndMissing.numC,
        numI: countsAndMissing === null ? 0 : countsAndMissing.numI,
        numEa: countsAndMissing === null ? 0 : countsAndMissing.numEa,
        numEnv: countsAndMissing === null ? 0 : countsAndMissing.numEnv
      },
      argumentsForDisplay: ''
    };
    row.argumentsForDisplay = getBenchmarkArgumentsAsNamePart(row);
    variants.set(key, row);
  }
  return row;
}

function addMissingCompareStatsRow(
  variants: Map<string, CompareStatsRow>,
  measurements: Measurements,
  bench: ProcessedResult,
  base: string,
  change: string
): void {
  const row = addOrGetCompareStatsRow(
    variants,
    null,
    measurements,
    bench,
    null
  );

  if (!row.missing) {
    row.missing = [];
  }

  row.missing.push({
    commitId: base.startsWith(measurements.commitId) ? change : base,
    criterion: measurements.criterion
  });
}

export interface VariantCountAndMissing {
  numV: number;
  numC: number;
  numI: number;
  numEa: number;
  numEnv: number;
  missing: Map<string, CompareStatsRow>;
}

/**
 * Missing data is recorded, and the missing criteria a collected into
 * the CompareStatsRow.
 */
export function countVariantsAndDropMissing(
  bench: ProcessedResult,
  base: string,
  change: string
): VariantCountAndMissing {
  const measurements = bench.measurements;
  const missing: Map<string, CompareStatsRow> = new Map();
  let lastEnvId = -1;
  let lastVarValue: string | null = null;
  let lastCores: string | null = null;
  let lastInputSize: string | null = null;
  let lastExtraArgs: string | null = null;

  let numV = 0;
  let numC = 0;
  let numI = 0;
  let numEa = 0;
  let numEnv = 0;

  function dropAsMissing(i: number): void {
    addMissingCompareStatsRow(missing, measurements[i], bench, base, change);
    measurements.splice(i, 1);
  }

  function createResult(): VariantCountAndMissing {
    // adjust the counts as needed
    if (numV > 0 || numC > 0 || numI > 0 || numEa > 0 || numEnv > 0) {
      for (const mi of missing.values()) {
        mi.details.numV = numV;
        mi.details.numC = numC;
        mi.details.numI = numI;
        mi.details.numEa = numEa;
        mi.details.numEnv = numEnv;
        mi.argumentsForDisplay = getBenchmarkArgumentsAsNamePart(mi);
      }
    }
    return { numV, numC, numI, numEa, numEnv, missing };
  }

  let i = 0;
  while (i < measurements.length) {
    const isLastItem = i + 1 >= measurements.length;

    const base = measurements[i];

    if (lastEnvId !== base.envId) {
      lastEnvId = base.envId;
      numEnv += 1;
    }

    if (lastVarValue !== base.runSettings.varValue) {
      lastVarValue = base.runSettings.varValue;
      numV += 1;
    }

    if (lastCores !== base.runSettings.cores) {
      lastCores = base.runSettings.cores;
      numC += 1;
    }

    if (lastInputSize !== base.runSettings.inputSize) {
      lastInputSize = base.runSettings.inputSize;
      numI += 1;
    }

    if (lastExtraArgs !== base.runSettings.extraArgs) {
      lastExtraArgs = base.runSettings.extraArgs;
      numEa += 1;
    }

    if (isLastItem) {
      dropAsMissing(i);
      return createResult();
    }

    const change = measurements[i + 1];

    if (
      // if the two set of measurements are not for the same thing
      // or for the same commit, then they don't pair up
      compareToSortForSinglePassChangeStatsNonStrict(base, change) !== 0 ||
      base.commitId === change.commitId
    ) {
      dropAsMissing(i);
    } else {
      i += 2;
    }
  }

  return createResult();
}

export interface StatsForBenchmark {
  stats: CompareStatsRow[];
  lastPlotId: number;
  numRunConfigs: number;
}

export async function calculateChangeStatsForBenchmark(
  bench: ProcessedResult,
  hasProfiles: HasProfile | null,
  base: string,
  change: string,
  baseOffset: number,
  changeOffset: number,
  perCriteria: Map<string, ComparisonStatsWithUnit> | null,
  lastPlotId: number,
  outputFolder: string | null = null,
  plotName: string | null = null
): Promise<StatsForBenchmark> {
  const measurements = bench.measurements;

  // sort measurements to create the structure of paired measurements
  measurements.sort(compareToSortForSinglePassChangeStats);

  // drop everything that doesn't pair up
  const countsAndMissing = countVariantsAndDropMissing(bench, base, change);

  if (measurements.length === 0) {
    // nothing to do, so just try returning the missing
    return {
      stats: [...countsAndMissing.missing.values()],
      lastPlotId,
      numRunConfigs: 0
    };
  }

  // check that we have the expected structure
  assertBasicPropertiesOfSortedMeasurements(bench, baseOffset, changeOffset);

  const variants: Map<string, CompareStatsRow> = countsAndMissing.missing;

  // now we have pairs of measurements
  // and we have various different criteria
  // we need to
  // - calculate the change statistics for each criterion
  const counts = await computeStatisticsAndInlinePlot(
    variants,
    countsAndMissing,
    bench,
    measurements,
    hasProfiles,
    baseOffset,
    changeOffset,
    perCriteria,
    lastPlotId,
    siteConfig.inlinePlotCriterion,
    outputFolder,
    plotName
  );

  return {
    stats: [...variants.values()],
    lastPlotId: counts.lastPlotId,
    numRunConfigs: counts.numRunConfigs
  };
}

export function flattenedAndSortedValues(
  values: ValuesPossiblyMissing[]
): number[] {
  const flattenedAndFiltered = <number[]>(
    values.flat().filter((v) => v !== null)
  );
  flattenedAndFiltered.sort((a, b) => a - b);
  return flattenedAndFiltered;
}

export function getMsFlattenedAndSorted(
  base: Measurements,
  change: Measurements
): { sortedBase: number[]; sortedChange: number[] } {
  // TODO: need to consider warmup setting there, before flattening
  const sortedBase = flattenedAndSortedValues(base.values);
  const sortedChange = flattenedAndSortedValues(change.values);
  return { sortedBase, sortedChange };
}

async function computeStatisticsAndInlinePlot(
  variants: Map<string, CompareStatsRow>,
  countsAndMissing: VariantCountAndMissing,
  bench: ProcessedResult,
  measurements: Measurements[],
  hasProfiles: HasProfile | null,
  baseOffset: number,
  changeOffset: number,
  perCriteria: Map<string, ComparisonStatsWithUnit> | null,
  lastPlotId: number,
  inlinePlotCriterion: string | null = null,
  outputFolder: string | null = null,
  plotName: string | null = null
): Promise<{ lastPlotId: number; numRunConfigs: number }> {
  let numRunConfigs = 0;

  for (let i = 0; i < measurements.length; i += 2) {
    const base = measurements[i + baseOffset];
    const change = measurements[i + changeOffset];

    const { sortedBase, sortedChange } = getMsFlattenedAndSorted(base, change);
    const changeStats = calculateChangeStatistics(sortedBase, sortedChange);

    const row = addOrGetCompareStatsRow(
      variants,
      countsAndMissing,
      change,
      bench,
      hasProfiles
    );

    // add the various details
    row.details.hasWarmup = siteConfig.canShowWarmup(change.values);
    // change in runId indicates a configuration drift
    if (row.inconsistentRunCfg === undefined || row.inconsistentRunCfg) {
      row.inconsistentRunCfg = base.runId !== change.runId;
    }

    if (!row.versionStats) {
      row.versionStats = {};
    }

    row.versionStats[change.criterion.name] = changeStats;

    if (change.criterion.name === inlinePlotCriterion) {
      numRunConfigs += 1;

      if (outputFolder !== null && plotName != null) {
        lastPlotId += 1;
        row.inlinePlot = await createInlinePlot(
          base.commitId,
          change.commitId,
          sortedBase,
          sortedChange,
          outputFolder,
          plotName,
          lastPlotId
        );
      }
    }

    if (perCriteria !== null) {
      recordPerCriteria(perCriteria, measurements, i, baseOffset, changeStats);
    }
  }

  return { lastPlotId, numRunConfigs };
}

async function createInlinePlot(
  base: string,
  change: string,
  sortedBase: number[],
  sortedChange: number[],
  outputFolder: string,
  plotName: string,
  plotId: number
): Promise<string> {
  if (inlinePlotCanvas === null) {
    inlinePlotCanvas = createCanvas(siteAesthetics.inlinePlot);
  }

  const data: ChangeData = getDataNormalizedToBaselineMedian(
    base,
    change,
    sortedBase,
    sortedChange
  );

  return await renderInlinePlot(
    inlinePlotCanvas,
    data,
    outputFolder,
    plotName,
    plotId,
    true
  );
}

const inlinePlotCanvasByNumExes: ChartJSNodeCanvas[] = [];

async function createExeInlinePlot(
  exeNames: string[],
  values: number[][],
  outputFolder: string,
  plotName: string,
  plotId: number,
  exeColors: Map<string, string>
): Promise<string> {
  if (!inlinePlotCanvasByNumExes[exeNames.length]) {
    const height = calculateInlinePlotHeight(exeNames.length);
    inlinePlotCanvasByNumExes[exeNames.length] = createCanvas({
      ...siteAesthetics.inlinePlot,
      height
    });
  }

  const data: ChangeData = getDataSeriesNormalizedToBaselineMedian(
    exeNames,
    values
  );

  const exeColorsArray = exeNames.map((e) => <string>exeColors.get(e));

  return await renderInlinePlot(
    inlinePlotCanvasByNumExes[exeNames.length],
    data,
    outputFolder,
    plotName,
    plotId,
    false,
    exeColorsArray
  );
}

function recordPerCriteria(
  perCriteria: Map<string, ComparisonStatsWithUnit>,
  measurements: Measurements[],
  i: number,
  offset: number,
  changeStats: ComparisonStatistics
) {
  const criterionName = measurements[i + offset].criterion.name;
  let allStats = perCriteria.get(criterionName);
  if (allStats === undefined) {
    allStats = {
      data: [],
      unit: measurements[i + offset].criterion.unit
    };
    perCriteria.set(criterionName, allStats);
  }
  allStats.data.push(changeStats);
}

export async function calculateAllChangeStatisticsAndInlinePlots(
  byExeSuiteBench: ResultsByExeSuiteBenchmark,
  hasProfiles: HasProfile | null,
  base: string,
  change: string,
  baseOffset: number,
  changeOffset: number,
  criteria: Map<string, ComparisonStatsWithUnit> | null = null,
  outputFolder: string | null = null,
  plotName: string | null = null
): Promise<{
  numRunConfigs: number;
  comparisonData: ByExeSuiteComparison;
  missing: MissingBenchmark[];
}> {
  const comparisonData = new Map<string, Map<string, CompareStatsTable>>();
  const missing: MissingBenchmark[] = [];

  // those two counts are likely always the same,
  // but for the moment, I'll keep them separate
  let lastPlotId = 0;
  let numRunConfigs = 0;

  for (const [exe, bySuite] of byExeSuiteBench.entries()) {
    const bySuiteCompare = new Map<string, CompareStatsTable>();
    comparisonData.set(exe, bySuiteCompare);

    for (const [suite, suiteWithBench] of bySuite.entries()) {
      const byBenchmark: CompareStatsTable = {
        benchmarks: [],
        criteria: suiteWithBench.criteria
      };

      for (const bench of suiteWithBench.benchmarks.values()) {
        await yieldToEventLoopPeriodically();
        const result = await calculateChangeStatsForBenchmark(
          { ...bench, measurements: [...bench.measurements] },
          hasProfiles,
          base,
          change,
          baseOffset,
          changeOffset,
          criteria,
          lastPlotId,
          outputFolder,
          plotName
        );

        for (const row of result.stats) {
          if (row.missing) {
            for (const m of row.missing) {
              if (m.criterion.name === 'total') {
                missing.push({ ...row.benchId, ...m });
              }
            }
          }
        }

        lastPlotId = result.lastPlotId;
        numRunConfigs += result.numRunConfigs;

        byBenchmark.benchmarks.push(...result.stats);
      }

      bySuiteCompare.set(suite, byBenchmark);
    }
  }
  return { numRunConfigs, comparisonData, missing };
}

/**
 * Flip the data around. For each suite, we want to have
 * all the data of the executors for each benchmark.
 */
export function groupDataBySuiteAndBenchmark(
  byExeSuiteBench: ResultsByExeSuiteBenchmark,
  suitesWithMultipleExecutors: string[]
): { bySuite: AcrossExesBySuite; executors: Set<string> } {
  const resultsBySuite = new Map<string, AllResultsByBenchmark>();
  const executors = new Set<string>();
  for (const [exe, bySuite] of byExeSuiteBench.entries()) {
    for (const [suite, byBench] of bySuite.entries()) {
      if (!suitesWithMultipleExecutors.includes(suite)) {
        // skip suites that only have a single executor
        continue;
      }
      executors.add(exe);

      let resultSuite = resultsBySuite.get(suite);
      if (resultSuite === undefined) {
        // TODO: the set of criteria here might differ
        //       across executors and benchmarks
        resultSuite = { benchmarks: new Map(), criteria: byBench.criteria };
        resultsBySuite.set(suite, resultSuite);
      }

      for (const [bench, result] of byBench.benchmarks.entries()) {
        let byBench = resultSuite.benchmarks.get(bench);
        if (byBench === undefined) {
          byBench = [];
          resultSuite.benchmarks.set(bench, byBench);
        }

        byBench.push(result);
      }
    }
  }

  return { bySuite: resultsBySuite, executors };
}

export async function calculateAcrossExesStatsAndAllPlots(
  byExeSuiteBench: ResultsByExeSuiteBenchmark,
  suitesWithMultipleExecutors: string[],
  hasProfiles: HasProfile | null,
  change: string,
  criteria: Map<string, ComparisonStatsWithUnit>,
  outputFolder: string,
  plotName: string
): Promise<BySuiteComparison> {
  const result = new Map<string, CompareStatsTable>();

  const { bySuite, executors } = groupDataBySuiteAndBenchmark(
    byExeSuiteBench,
    suitesWithMultipleExecutors
  );

  const exeColors = siteAesthetics.getColorsForExecutors(executors);
  let lastPlotId = 0;

  for (const [suite, suiteWithBench] of bySuite.entries()) {
    const byBenchmark: CompareStatsTable = {
      benchmarks: [],
      criteria: suiteWithBench.criteria
    };

    for (const results of suiteWithBench.benchmarks.values()) {
      await yieldToEventLoopPeriodically();

      // 1. calculate stats and inline plots per benchmark
      const result = await calculateAcrossExesStatsForBenchmark(
        results,
        hasProfiles,
        change,
        criteria,
        lastPlotId,
        outputFolder,
        plotName,
        exeColors
      );

      lastPlotId = result.lastPlotId;
      byBenchmark.benchmarks.push(...result.stats);
    }

    // if there's no data, we don't report this as a result
    if (byBenchmark.benchmarks.length > 0) {
      // 2. create per-suite overview plot
      const changeData = getChangeDataByExe(byBenchmark, 'total');
      const runTimeFactor = calculateRunTimeFactorFor(changeData);

      byBenchmark.overviewSvgUrl = await renderOverviewPlot(
        outputFolder,
        plotName,
        suite,
        runTimeFactor,
        changeData.labels.map((l) => <string>exeColors.get(l))
      );
      byBenchmark.baselineExeName = changeData.labels[0];

      result.set(suite, byBenchmark);
    }
  }

  return result;
}

function getRunSettingsAndCriterionKey(m: Measurements): string {
  const rs = m.runSettings;
  return (
    `${m.envId}|${rs.varValue}|${rs.cores}|${rs.inputSize}|` +
    `${rs.extraArgs}|${m.criterion.name}`
  );
}

export async function calculateAcrossExesStatsForBenchmark(
  results: ProcessedResult[],
  hasProfiles: HasProfile | null,
  change: string,
  perCriteria: Map<string, ComparisonStatsWithUnit>,
  lastPlotId: number,
  outputFolder: string,
  plotName: string,
  exeColors: Map<string, string>
): Promise<{
  stats: CompareStatsRow[];
  lastPlotId: number;
}> {
  const resultStats = new Map<string, CompareStatsRow>();

  // sort results alphabetically, and results[0] is the baseline
  results.sort((a, b) => a.exe.localeCompare(b.exe));

  // identify the exes
  const exes = new Set<string>();
  for (const result of results) {
    exes.add(result.exe);
  }

  const exesArr = [...exes];

  assert(exes.size === results.length, 'We expect a single result per exe');

  const changeMeasurements = results.map((result) =>
    result.measurements
      .filter((m) => change.startsWith(m.commitId))
      .sort(compareToSortForSinglePassChangeStats)
  );

  const changeMeasurementsByKey = changeMeasurements.map((ms) => {
    const byKey = new Map<string, Measurements>();
    for (const m of ms) {
      const key = getRunSettingsAndCriterionKey(m);
      if (!byKey.has(key)) {
        byKey.set(key, m);
      }
    }
    return byKey;
  });

  const count = countVariantsAndDropMissing(
    {
      ...results[0],
      measurements: [...results[0].measurements].sort(
        compareToSortForSinglePassChangeStats
      )
    },
    '',
    ''
  );

  // the measurements may still mix different run ids
  // since we assume the same set of criteria for all results,
  // we iterate over the measurements of the baseline exe
  const iterM = changeMeasurements[0];
  for (let i = 0; i < iterM.length; i += 1) {
    const criterion = iterM[i].criterion.name;

    const values: number[][] = [];

    const key = getRunSettingsAndCriterionKey(iterM[i]);
    for (const byKey of changeMeasurementsByKey) {
      const m = byKey.get(key);
      if (m) {
        values.push(flattenedAndSortedValues(m.values));
      } else {
        values.push([0]);
      }
    }

    const stats = calculateChangeStatisticsForFirstAsBaseline(values);

    const row = addOrGetCompareStatsRow(
      resultStats,
      count,
      iterM[i],
      results[0],
      hasProfiles
    );

    // initialize the exeStats with the executor names
    if (!row.exeStats) {
      row.exeStats = [];
      for (const result of results) {
        row.exeStats.push({
          exeName: result.exe,
          criteria: {}
        });
      }
    }

    // populate the exeStats for the current criterion
    for (let j = 0; j < stats.length; j += 1) {
      row.exeStats[j].criteria[criterion] = stats[j];
    }

    if (criterion === siteConfig.inlinePlotCriterion && exesArr.length >= 1) {
      lastPlotId += 1;
      row.inlinePlot = await createExeInlinePlot(
        exesArr,
        values,
        outputFolder,
        plotName,
        lastPlotId,
        exeColors
      );
    }

    // TODO: extract per criteria for overview plot
  }

  return { stats: [...resultStats.values()], lastPlotId };
}

export interface ChangeData {
  /** Labels for the data series to be plotted. */
  labels: string[];

  /** Data of the data series. */
  data: number[][];
}

export type BySuiteChangeData = Map<string, ChangeData>;
export type ByGroupChangeData = Map<string, ChangeData>;

export function getChangeDataBySuiteAndExe(
  byExeSuiteBench: ByExeSuiteComparison,
  criterion: string
): BySuiteChangeData {
  const bySuiteAndExe = new Map<string, ChangeData>();

  for (const [exe, bySuite] of byExeSuiteBench.entries()) {
    for (const [suite, byBench] of bySuite.entries()) {
      let bySuiteChangeData = bySuiteAndExe.get(suite);
      if (bySuiteChangeData === undefined) {
        bySuiteChangeData = { labels: [], data: [] };
        bySuiteAndExe.set(suite, bySuiteChangeData);
      }

      const changeDataForExe: number[] = [];

      for (const bench of byBench.benchmarks.values()) {
        if (bench.versionStats === undefined) {
          continue;
        }

        const changeStats = bench.versionStats[criterion];
        if (changeStats === undefined) {
          continue;
        }

        changeDataForExe.push(changeStats.change_m);
      }

      bySuiteChangeData.labels.push(exe);
      bySuiteChangeData.data.push(changeDataForExe);
    }
  }

  return bySuiteAndExe;
}

export function getChangeDataByExe(
  byBenchmark: CompareStatsTable,
  criterion: string
): ChangeData {
  const byExe: ChangeData = { labels: [], data: [] };

  for (const b of byBenchmark.benchmarks) {
    if (!b.exeStats) {
      throw new Error('Expected exeStats to be defined already');
    }
    for (const e of b.exeStats) {
      let i = byExe.labels.indexOf(e.exeName);
      if (i < 0) {
        i = byExe.labels.length;
        byExe.labels.push(e.exeName);
        byExe.data.push([]);
      }

      byExe.data[i].push(e.criteria[criterion].change_m);
    }
  }

  return byExe;
}

export function calculateRunTimeFactor(
  changeData: BySuiteChangeData
): BySuiteChangeData {
  const bySuiteAndExe = new Map<string, ChangeData>();

  for (const [suite, data] of changeData.entries()) {
    const result = calculateRunTimeFactorFor(data);
    bySuiteAndExe.set(suite, result);
  }

  return bySuiteAndExe;
}

function calculateRunTimeFactorFor(data: ChangeData) {
  const bySuiteChangeData: ChangeData = { labels: data.labels, data: [] };

  for (const exe of data.data) {
    bySuiteChangeData.data.push(exe.map((v) => v + 1));
  }

  return bySuiteChangeData;
}

/**
 * If there's only a single exe in each suite, flip the data around.
 */
export function arrangeChangeDataForChart(
  changeData: BySuiteChangeData
): ByGroupChangeData {
  const [allAreTheSame, exeName] = allExesAreTheSame(changeData);

  if (!allAreTheSame || exeName === null) {
    return changeData;
  }

  const byExe = new Map<string, ChangeData>();
  const newData: ChangeData = { labels: [], data: [] };
  byExe.set(exeName, newData);

  for (const [suite, data] of changeData.entries()) {
    newData.labels.push(suite);
    newData.data.push(data.data[0]);
  }

  return byExe;
}

export function allExesAreTheSame(
  changeData: BySuiteChangeData
): [boolean, string | null] {
  let allExesAreTheSame = true;
  let exeName: string | null = null;

  for (const data of changeData.values()) {
    if (data.labels.length !== 1) {
      allExesAreTheSame = false;
      break;
    }

    if (exeName === null) {
      exeName = data.labels[0];
    } else if (exeName !== data.labels[0]) {
      allExesAreTheSame = false;
      break;
    }
  }

  if (!allExesAreTheSame) {
    exeName = null;
  }

  return [allExesAreTheSame, exeName];
}

export function calculateDataForOverviewPlot(
  byExeSuiteBench: ByExeSuiteComparison,
  criterion: string
): ByGroupChangeData {
  const changeData = getChangeDataBySuiteAndExe(byExeSuiteBench, criterion);
  const runTimeFactor = calculateRunTimeFactor(changeData);
  return arrangeChangeDataForChart(runTimeFactor);
}

export async function prepareCompareView(
  results: MeasurementData[],
  trials: TrialDetails[],
  hasProfiles: HasProfile | null,
  reportId: string,
  projectSlug: string,
  revDetails: RevisionComparison,
  reportOutputFolder: string
): Promise<CompareViewWithData> {
  const collatedMs = collateMeasurements(results);

  const navigation = getNavigation(collatedMs);

  const allStats = await calculateAllStatisticsAndRenderPlots(
    collatedMs,
    navigation.navExeComparison.suites,
    hasProfiles,
    revDetails.baseCommitId,
    revDetails.changeCommitId,
    reportId,
    reportOutputFolder,
    `${reportId}/inline`
  );

  const data: CompareViewWithData = {
    rebenchVersion,
    revisionFound: true,
    project: projectSlug,
    baselineHash: revDetails.baseCommitId,
    changeHash: revDetails.changeCommitId,
    baselineHash6: revDetails.baseCommitId6,
    changeHash6: revDetails.changeCommitId6,
    base: <RevisionData>revDetails.base,
    change: <RevisionData>revDetails.change,

    navigation,
    hasExeComparison: navigation.navExeComparison.suites.length > 0,

    notInBoth: allStats.acrossVersions.missing.length > 0,

    stats: { ...allStats, environments: environmentsOf(trials) },
    environmentTable: toEnvironmentTable(
      summarizeEnvironments(
        trials,
        revDetails.baseCommitId,
        revDetails.changeCommitId
      )
    ),
    config: {
      reportsUrl: siteConfig.reportsUrl,
      overviewPlotWidth: siteAesthetics.overviewPlotWidth
    }
    // reportId,
  };

  return data;
}

function filterOutZeroChange(criteria: Map<string, ComparisonStatsWithUnit>) {
  const removed: string[] = [];
  for (const key of criteria.keys()) {
    const stats = criteria.get(key);
    if (stats?.data.every((s) => s.change_m === 0 && s.median === 0)) {
      criteria.delete(key);
      removed.push(key);
    }
  }
  return removed;
}

function removeCriteriaV(
  comparisonData: ByExeSuiteComparison,
  removed: string[]
) {
  for (const bySuite of comparisonData.values()) {
    for (const byBench of bySuite.values()) {
      for (const r of removed) {
        delete byBench.criteria[r];
      }
    }
  }
}

function removeCriteriaE(acrossExes: BySuiteComparison, removed: string[]) {
  for (const byBench of acrossExes.values()) {
    for (const r of removed) {
      delete byBench.criteria[r];
    }
  }
}

export async function calculateAllStatisticsAndRenderPlots(
  byExeSuiteBench: ResultsByExeSuiteBenchmark,
  suitesWithMultipleExecutors: string[],
  hasProfiles: HasProfile | null,
  base: string,
  change: string,
  reportId: string,
  reportOutputFolder: string,
  inlinePlotName: string
): Promise<AllStats> {
  const { baseOffset, changeOffset } = getCommitOffsetsInSortedMeasurements(
    base,
    change
  );

  const absolutePath = `${reportOutputFolder}/${reportId}`;
  mkdirSync(absolutePath, { recursive: true });

  const criteriaAcrossVersions = new Map<string, ComparisonStatsWithUnit>();
  const criteriaAcrossExes = new Map<string, ComparisonStatsWithUnit>();

  const { numRunConfigs, comparisonData, missing } =
    await calculateAllChangeStatisticsAndInlinePlots(
      byExeSuiteBench,
      hasProfiles,
      base,
      change,
      baseOffset,
      changeOffset,
      criteriaAcrossVersions,
      reportOutputFolder,
      inlinePlotName
    );

  const acrossExes = await calculateAcrossExesStatsAndAllPlots(
    byExeSuiteBench,
    suitesWithMultipleExecutors,
    hasProfiles,
    change,
    criteriaAcrossExes,
    reportOutputFolder,
    inlinePlotName + '-exe'
  );

  const removedCriteriaV = filterOutZeroChange(criteriaAcrossVersions);
  const removedCriteriaE = filterOutZeroChange(criteriaAcrossExes);
  removeCriteriaV(comparisonData, removedCriteriaV);
  removeCriteriaE(acrossExes, removedCriteriaE);

  const plotData = calculateDataForOverviewPlot(comparisonData, 'total');

  const files = await renderOverviewPlots(
    reportOutputFolder,
    `${reportId}/overview`,
    plotData
  );

  return {
    acrossVersions: {
      summary: {
        stats: calculateSummaryOfChangeSummaries(criteriaAcrossVersions),
        numRunConfigs,
        overviewPngUrl: files.png,
        overviewSvgUrls: files.svg
      },
      allMeasurements: comparisonData,
      missing
    },
    acrossExes
  };
}

export function getNavigation(
  data: ResultsByExeSuiteBenchmark
): CompareNavPartial {
  const executors = new Map<string, Set<string>>(); // executor -> suites
  const allSuites = new Map<string, Set<string>>(); // suite -> executors

  for (const [exe, suites] of data.entries()) {
    executors.set(exe, new Set(suites.keys()));

    for (const suite of suites.keys()) {
      let execs: Set<string> | undefined = allSuites.get(suite);
      if (!execs) {
        execs = new Set();
        allSuites.set(suite, execs);
      }
      execs.add(exe);
    }
  }

  const result: { exeName: string; suites: string[] }[] = [];
  const exes = Array.from(executors.entries());
  exes.sort((a, b) => a[0].localeCompare(b[0]));
  for (const [key, val] of exes) {
    const suitesSorted = Array.from(val);
    suitesSorted.sort((a, b) => a.localeCompare(b));
    result.push({ exeName: key, suites: suitesSorted });
  }

  const suitesWithMultipleExecutors: string[] = [];
  for (const [suite, execs] of allSuites) {
    if (execs.size > 1) {
      suitesWithMultipleExecutors.push(suite);
    }
  }

  suitesWithMultipleExecutors.sort((a, b) => a.localeCompare(b));

  return {
    nav: result,
    navExeComparison: { suites: suitesWithMultipleExecutors }
  };
}
