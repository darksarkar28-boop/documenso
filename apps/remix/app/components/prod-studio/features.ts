import { BATCH_1_FEATURES } from './batch-1-state';
import { BATCH_2_FEATURES } from './batch-2-state';
import { BATCH_3_FEATURES } from './batch-3-state';
import { BATCH_4_FEATURES } from './batch-4-state';
import { BATCH_5_FEATURES } from './batch-5-state';
import { BATCH_6_FEATURES } from './batch-6-state';
import { BATCH_7_FEATURES } from './batch-7-state';
import { BATCH_8_FEATURES } from './batch-8-state';
import { BATCH_9_FEATURES } from './batch-9-state';
import { BATCH_10_FEATURES } from './batch-10-state';
import { BATCH_11_FEATURES } from './batch-11-state';
import { BATCH_12_FEATURES } from './batch-12-state';
import { BATCH_13_FEATURES } from './batch-13-state';
import { BATCH_14_FEATURES } from './batch-14-state';
import { BATCH_15_FEATURES } from './batch-15-state';
import { BATCH_16_FEATURES } from './batch-16-state';

export const features = [
  ...BATCH_1_FEATURES,
  ...BATCH_2_FEATURES,
  ...BATCH_3_FEATURES,
  ...BATCH_4_FEATURES,
  ...BATCH_5_FEATURES,
  ...BATCH_6_FEATURES,
  ...BATCH_7_FEATURES,
  ...BATCH_8_FEATURES,
  ...BATCH_9_FEATURES,
  ...BATCH_10_FEATURES,
  ...BATCH_11_FEATURES,
  ...BATCH_12_FEATURES,
  ...BATCH_13_FEATURES,
  ...BATCH_14_FEATURES,
  ...BATCH_15_FEATURES,
  ...BATCH_16_FEATURES,
];
export type StudioFeature = (typeof features)[number];
