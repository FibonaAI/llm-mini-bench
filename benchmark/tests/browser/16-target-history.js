  // Task picker and selected targets show read-only exact (route, Thinking) history for the active bank.
  const historyRoute={id:'route-history',provider_id:'history-lab',model:'history-model',model_display_name:'History Model',account_ref:'history-account',account_evidence:'configured_binding',thinking_levels:['high','low','medium']};
  const historyTarget={id:'history-target',route_id:'route-history',thinking:'high',model:'history-model'};
  const historyRuns=[
    {id:'history-run-old',status:'completed',created_at:'2026-11-02T08:00:00Z',bank_version:'1.0',targets:[historyTarget],sample_count:36,sample_status_counts:{completed:36},result_quality:{},metrics:{mean_score:.82,score_complete:true},baseline_targets:[{target_id:'history-target',baseline_eligible:true,baseline_id:'c'.repeat(64)}],plan:{bank_version:'1.0',targets:[historyTarget]},samples:[],budget:{}},
    {id:'history-run-new',status:'completed',created_at:'2026-11-25T09:30:00Z',bank_version:'1.0',targets:[historyTarget],sample_count:36,sample_status_counts:{completed:34,timeout:2},result_quality:{},metrics:{mean_score:.7,score_complete:true},plan:{bank_version:'1.0',targets:[historyTarget]},samples:[],budget:{}},
    {id:'history-run-v2',status:'failed',created_at:'2026-11-30T09:30:00Z',bank_version:'2.0',targets:[{...historyTarget,thinking:'medium'}],sample_count:12,sample_status_counts:{failed:12},result_quality:{},metrics:{},plan:{bank_version:'2.0',targets:[{...historyTarget,thinking:'medium'}]},samples:[],budget:{}}
  ];
  routes.push(historyRoute);runs.push(...historyRuns);
  await page.locator('[data-view-link="runs"]').click();
  const historyRunsLoaded=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/bench/runs');
  await page.locator('#refresh-data').click();await historyRunsLoaded;
  const historyPicker=page.locator('#task-picker .dp-popup.dp-inline');
  require(await historyPicker.locator('.dp-hist-legend').count()===1,'Task picker must explain history markers');
  await historyPicker.locator('.dp-search').fill('history-model');
  const historyChip=think=>historyPicker.locator(`.dp-search-row .dp-think[data-think="${think}"]`);
  await historyChip('high').waitFor({state:'visible'});
  require(await historyChip('high').getAttribute('data-history')==='baseline','Exact route/Thinking with a baseline must show the baseline marker');
  require(await historyChip('high').locator('.dp-hist-dot.is-timeout').count()===1,'Last run with timeouts must use the timeout mark');
  require(await historyChip('high').evaluate(node=>node.firstElementChild?.classList.contains('dp-hist-marks')&&node.firstChild===node.firstElementChild),'History marks must lead the Thinking label');
  require((await historyChip('high').getAttribute('title')).includes('上次运行'),'History tooltip missing last run');
  require(await historyChip('low').getAttribute('data-history')===null,'Never-run Thinking level must stay unmarked');
  require(await historyChip('medium').getAttribute('data-history')===null,'Other-bank history leaked into the active bank picker');
  await historyChip('high').click();
  const selectedDisclosure=page.locator('details.selected-targets');
  const selectedWasOpen=await selectedDisclosure.evaluate(node=>node.open);
  if(!selectedWasOpen)await selectedDisclosure.locator('> summary').click();
  const historyLine=page.locator('#run-selected-targets .selected-target-history');
  await historyLine.first().waitFor({state:'visible'});
  const historyText=await historyLine.first().innerText();
  require(historyText.includes('有基线')&&historyText.includes('2 超时')&&historyText.includes('共 2 次'),'Selected target history summary is wrong: '+historyText);
  require(await historyLine.first().getAttribute('data-history-run-id')==='history-run-new','History link must point at the latest run');
  const historyGeometry=await page.locator('#run-selected-targets .selected-target').first().evaluate(node=>({width:node.getBoundingClientRect().width,scroll:node.scrollWidth,client:node.clientWidth}));
  require(historyGeometry.scroll<=historyGeometry.client+1,'Selected target history line overflows horizontally');
  await page.locator('#task-picker').screenshot({path:ARTIFACTS+'/target-history-picker.png'});
  await page.locator('#run-selected-targets').screenshot({path:ARTIFACTS+'/target-history-selected.png'});
  const historyDetail=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/bench/runs/history-run-new');
  await historyLine.first().click();await historyDetail;
  require(!posts.some(post=>post.path==='/api/bench/tasks'&&JSON.stringify(post.body).includes('route-history')),'Viewing target history submitted paid work');
  if(!selectedWasOpen)await selectedDisclosure.locator('> summary').click();
  await historyChip('high').click();
  await historyPicker.locator('.dp-search').fill('');
  routes.splice(routes.indexOf(historyRoute),1);
  // Keep the history runs: the opened run stays selected and later refreshes still fetch its detail.
  const historyCleared=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/bench/runs');
  await page.locator('#refresh-data').click();await historyCleared;
  await page.locator('[data-view-link="analysis"]').click();
