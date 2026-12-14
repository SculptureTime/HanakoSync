import * as hana1660 from './adapters/hana-1.6.60.js';

const ADAPTERS = [hana1660];

// 根据当前宿主环境选择匹配的宿主适配层
export async function getHostAdapter(ctx, options = {}) {
  const adapter = ADAPTERS[0];
  const compatibility = await adapter.detectHostCompatibility(ctx, options);
  return {adapter, compatibility};
}

export {hana1660 as defaultAdapter};
