import {WorkflowError} from '../../domain/workflow.mjs';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROLES=new Set(['Viewer','Analyst','Reviewer','Admin']);
const validName=value=>typeof value==='string'&&value.trim().length>0&&value.trim().length<=200&&!/[\u0000-\u001f\u007f]/.test(value)?value.trim():null;

// Only hydrate retained page/queue rows, after the search fingerprint is finalized.
// Membership metadata is current at this transaction, not pinned to a cursor.
export async function hydrateWorkspaceAssignees(client,{organizationId,items,asOf}){
  if(!UUID.test(organizationId)||!Array.isArray(items)||items.length>110||typeof asOf!=='string'||!Number.isFinite(Date.parse(asOf))||new Date(asOf).toISOString()!==asOf)throw new WorkflowError('STATE_INVALID');
  const ids=new Set();
  for(const item of items){const id=item?.internal?.assigneeId;if(id!==null){if(typeof id!=='string'||!UUID.test(id))throw new WorkflowError('STATE_INVALID');ids.add(id);}}
  const rows=ids.size?(await client.query(`SELECT m.actor_id AS id,m.active,m.role,(u.id IS NOT NULL) AS user_exists,
    CASE WHEN m.active AND m.role IN ('Viewer','Analyst','Reviewer','Admin') THEN u.name ELSE NULL END AS name
    FROM workflow_member m LEFT JOIN auth_user u ON u.id=m.actor_id
    WHERE m.organization_id=$1 AND m.actor_id=ANY($2::uuid[])`,[organizationId,[...ids]])).rows:[];
  const members=new Map(rows.filter(row=>ids.has(row.id)).map(row=>[row.id,row]));
  for(const item of items){
    const id=item.internal.assigneeId,m=members.get(id);
    let status=id===null?'UNASSIGNED':'UNAVAILABLE',name=null;
    if(m&&ROLES.has(m.role)){
      if(m.active===false)status='INACTIVE';
      else if(m.active===true&&m.user_exists===true){status='ACTIVE';name=validName(m.name);}
    }
    item.assignee={id,name,status,asOf};
  }
}
