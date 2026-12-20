// Server-only route for an owner-private Site. Never pass through caller headers,
// inbound target URLs, project selectors, credentials, cookies or redirects.
const reviewHub = 'https://review-desk.example.invalid';
export async function forwardReview(request, env, project) {
  const denied = (error,status) => Response.json({error},{status,headers:{'Cache-Control':'no-store'}});
  const url = new URL(request.url);
  const write = request.method==='POST';
  if (!write && request.method!=='GET') return denied('不支持的请求。',405);
  if (!env.REVIEW_ACCESS || !env.REVIEW_KEY || !/^[a-z][a-z0-9_]*$/.test(project)) return denied('评审服务尚未连接。',503);
  if (write && request.headers.get('origin')!==url.origin) return denied('请在当前网站提交。',403);
  if (write && !request.headers.get('content-type')?.startsWith('multipart/form-data')) return denied('表单格式无效。',400);
  if (write && +request.headers.get('content-length')>13*1024*1024) return denied('附件过大。',413);
  const target = new URL('/reviews/'+project,reviewHub);
  if (!write && url.searchParams.has('audio')) target.searchParams.set('audio',url.searchParams.get('audio'));
  const headers = {'X-Review-Key':env.REVIEW_KEY,'OAI-Sites-Authorization':'Bearer '+env.REVIEW_ACCESS};
  if (write) headers['Content-Type']=request.headers.get('content-type');
  try {
    const response = await fetch(target, {method:request.method, headers, body:write?request.body:null,redirect:'manual'});
    const type = response.headers.get('content-type')||'';
    if (!type.startsWith('application/json') && !type.startsWith('audio/')) return denied('评审服务连接失败。',502);
    const out = new Headers({'Content-Type':type,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
    if (type.startsWith('audio/') && response.headers.has('content-length')) out.set('Content-Length',response.headers.get('content-length'));
    return new Response(response.body,{status:response.status,headers:out});
  } catch { return denied('评审服务暂时无法连接。',502); }
}
