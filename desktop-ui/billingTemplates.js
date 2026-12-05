// Editable examples, verified 2026-12-05. Names never select runtime behavior.
// Custom connectors use exactly the same schema and execution path.
export const billingTemplates = [
  { name:'OpenAI management API', source:'https://developers.openai.com/api/docs/guides/spend-limits', schema:{version:1,baseUrl:'https://api.openai.com/v1',authHeader:'Authorization',authPrefix:'Bearer ',capabilities:{
    costs:{path:'/organization/costs',query:{start_time:'{{startUnix}}',end_time:'{{endUnix}}','project_ids[]':'{{project}}'},rows:'data.*.results.*',next:'next_page',fields:{amount:'amount.value',currency:'amount.currency',project:'project_id'}},
    projects:{path:'/organization/projects',rows:'data.*',next:'last_id',hasMore:'has_more',fields:{id:'id',name:'name'}},
    limits:{path:'/organization/projects/{{project}}/api_keys/{{keyID}}',fields:{id:'id',amountInMinorUnits:'spend_limit.threshold_amount',currency:'spend_limit.currency',period:'spend_limit.interval'}},
    setLimit:{method:'POST',path:'/organization/projects/{{project}}/api_keys/{{keyID}}',body:{spend_limit:{threshold_amount:'{{minorAmount}}',currency:'{{currency}}',interval:'month'}},fields:{id:'id',amountInMinorUnits:'spend_limit.threshold_amount',currency:'spend_limit.currency',period:'spend_limit.interval'}}
  }}},
  { name:'Claude cost analytics',source:'https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api',schema:{version:1,baseUrl:'https://api.anthropic.com',authHeader:'x-api-key',authPrefix:'',capabilities:{
    costs:{path:'/v1/organizations/analytics/cost',headers:{'anthropic-version':'2026-10-21','anthropic-beta':'analytics-usage-cost-2026-08-24'},query:{starting_at:'{{start}}',ending_at:'{{end}}'},rows:'data.*',next:'next_page',fields:{amountInCents:'cost.amount',currency:'cost.currency',start:'starting_at',end:'ending_at'}}
  }}},
  { name:'DeepSeek balance',source:'https://api-docs.deepseek.com/api/get-user-balance',schema:{version:1,baseUrl:'https://api.deepseek.com',authHeader:'Authorization',authPrefix:'Bearer ',capabilities:{
    balance:{path:'/user/balance',rows:'balance_infos.*',fields:{balance:'total_balance',currency:'currency',granted:'granted_balance'}}
  }}},
];
