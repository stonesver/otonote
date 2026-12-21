import test from 'node:test';
import assert from 'node:assert/strict';
import {eventPresentationState,updateEventSummary} from '../src/lib/event-presentation.mjs';

test('progress and condition updates keep the event attribute image mounted',()=>{
 const created=[];
 const doc={
  createTextNode:data=>({data}),
  createElement(tag){
   if(tag==='img'){
    const image={getAttribute:key=>image[key]};
    created.push(image);return image;
   }
   return {append(node){this.lastChild=node;},prepend(image){
    this.firstElementChild=image;
    image.remove=()=>{this.firstElementChild=null;};
    image.replaceWith=next=>this.prepend(next);
   }};
  }
 };
 const strip={ownerDocument:doc,children:[],get childElementCount(){return this.children.length;},
  get lastElementChild(){return this.children.at(-1);},append(node){this.children.push(node);node.remove=()=>this.children.pop();}};
 for(let tick=0;tick<100;tick++)updateEventSummary(strip,'/jade.webp',['活动','30 火','自动选曲']);
 updateEventSummary(strip,'/jade.webp',['活动','20 火']);
 assert.equal(created.length,1);
 assert.equal(strip.children.length,2);
 assert.equal(strip.children[1].lastChild.data,'20 火');
 updateEventSummary(strip,'/azure.webp',['另一活动']);
 assert.equal(strip.children[0].firstElementChild.src,'/azure.webp');
 updateEventSummary(strip,null,['无属性']);
 assert.equal(strip.children[0].firstElementChild,null);
});

test('event view distinguishes ready, live partials, final results and no matches',()=>{
 assert.equal(eventPresentationState(),'setup');
 assert.equal(eventPresentationState({running:true,hasResults:true}),'running');
 assert.equal(eventPresentationState({hasResults:true,feedbackState:'complete'}),'results');
 assert.equal(eventPresentationState({feedbackState:'complete'}),'empty');
});
test('errors and stopped searches retain their state even when partial results exist',()=>{
 for(const feedbackState of ['error','stopped'])for(const hasResults of [true,false])assert.equal(eventPresentationState({feedbackState,hasResults}),feedbackState);
 assert.equal(eventPresentationState({quick:true,running:true,feedbackState:'error'}),'quick');
});
