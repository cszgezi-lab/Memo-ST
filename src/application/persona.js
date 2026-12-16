

/** persona orchestration. Dependencies are limited by service-contracts.js. */
export function createPersonaService(appScope) {
function assertNoRetrospective(){if(appScope.retrospectiveOperation)throw new Error('请先停止复盘，再处理人物批次');}

function ownLaunch(work){
    const launch=work.finally(()=>{
      if(appScope.personaLaunch!==launch)return;
      appScope.personaLaunch=null;
      appScope.dynamicPersona.wake();
      appScope.notify();
    });
    appScope.personaLaunch=launch;
    appScope.notify();
    return launch;
  }

function reservePersonaCommand(task){
    assertNoRetrospective();if(appScope.personaLaunch)throw new Error('人设任务正在准备，请稍后再试');
    const command=appScope.personaCommandVersion;
    const guard=()=>{if(command!==appScope.personaCommandVersion)throw Object.assign(new Error('CANCELED'),{code:'CANCELED'});};
    return ownLaunch(Promise.resolve().then(()=>{guard();return task(guard);}));
  }

function queueDynamicPersona({catchUp=false}={}){
    assertNoRetrospective();
    if(appScope.personaLaunch)return appScope.personaLaunch;
    const token=appScope.epoch,command=appScope.personaCommandVersion;
    const guard=()=>{appScope.assertCurrent(token);if(command!==appScope.personaCommandVersion||!appScope.enabled)throw Object.assign(new Error('人设启动已取消'),{code:'CANCELED'});};
    const work=appScope.logged('persona',async()=>{
      if(!appScope.enabled)throw new Error('插件已暂停，请先启用插件，再更新人设');
      guard();await appScope.dynamicPersona.load();guard();
      if(appScope.dynamicPersona.state.busy)return {message:'人设任务正在运行，无需重复启动',level:'info'};
      const unfinished=['running','paused','failed'].includes(appScope.dynamicPersona.state.manualPlan?.status);
      if(!appScope.core.settings.dynamicPersonaEnabled)await appScope.saveSettings({dynamicPersonaEnabled:true});guard();
      // Unfinished user queue continues; otherwise sync only characters whose interaction
      // watermark is reached (no forced calls for characters without new scenes).
      return unfinished?appScope.dynamicPersona.resumeManual():appScope.dynamicPersona.drain({maxBatches:catchUp?6:2});
    });
    return ownLaunch(work);
  }

function retryDynamicPersonaManualBatch(options = {}){
    return reservePersonaCommand(async () => {
      if (!appScope.enabled) throw new Error('请先启用插件');
      const guard = appScope.personaCommandVersion;
      await appScope.dynamicPersona.load({savedOnly:true});
      appScope.assertCurrent();
      if (guard !== appScope.personaCommandVersion) throw Object.assign(new Error('CANCELED'),{code:'CANCELED'});
      const plan = appScope.dynamicPersona.state.manualPlan;
      const selected = plan?.items?.find((row,i) => options.id ? row.id === options.id :
        Number.isInteger(options.index) ? i === options.index :
        row.startIndex === options.startIndex && row.endIndex === options.endIndex);
      if (!selected) throw new Error('请选择未完成的人物批次');
      return appScope.dynamicPersona.manageBatches([appScope.dynamicPersona.batchKeyOf(selected,true)],'retry');
    });
  }

async function manageDynamicPersonaCandidate(action,options){
    assertNoRetrospective();
    appScope.assertCurrent();if(appScope.personaLaunch)throw new Error('人设任务正在准备，请先暂停后管理批次');
    const token=appScope.epoch,command=appScope.personaCommandVersion;
    await appScope.dynamicPersona.load();appScope.assertCurrent(token);
    if(command!==appScope.personaCommandVersion)throw Object.assign(new Error('人设批次操作已取消'),{code:'CANCELED'});
    return appScope.dynamicPersona[action](options);
  }
  return Object.freeze({ assertNoRetrospective, reservePersonaCommand, queueDynamicPersona, retryDynamicPersonaManualBatch, manageDynamicPersonaCandidate });
}
