import {useEffect,useState} from 'react';
import type {User} from '../shared/types';

export function UserAvatar({user,size=30}:{user:Pick<User,'name'|'nickname'|'avatar_url'>;size?:number}){
 const [failed,setFailed]=useState(false);
 useEffect(()=>setFailed(false),[user.avatar_url]);
 return <span className="lm-avatar" style={{width:size,height:size,fontSize:size>40?26:13}}>{user.avatar_url&&!failed?<img src={user.avatar_url} alt="" onError={()=>setFailed(true)}/>:Array.from(user.nickname||user.name)[0]?.toUpperCase()}</span>;
}
