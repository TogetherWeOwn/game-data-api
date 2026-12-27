---- MODULE FollowupSettlement ----
EXTENDS Naturals

CONSTANTS
  CheckNewerSweepInUnsettled,
  FilterCachedReply

VARIABLES
  sweep2Started,
  followup,
  everSettled,
  ticketIssued,
  lease,
  dispatch,
  replyCache,
  phase,
  badSuperseded,
  badCachedRetry

vars == <<sweep2Started, followup, everSettled, ticketIssued, lease, dispatch, replyCache, phase, badSuperseded, badCachedRetry>>

Parents == {"p1", "p2", "p3"}
SweepOf(p) == IF p = "p3" THEN 2 ELSE 1
NewerSweep(s) == s = 1 /\ sweep2Started

Init ==
  /\ sweep2Started = FALSE
  /\ followup = [s \in 1..2 |-> "none"]
  /\ everSettled = [s \in 1..2 |-> FALSE]
  /\ ticketIssued = [s \in 1..2 |-> FALSE]
  /\ lease = [p \in Parents |-> FALSE]
  /\ dispatch = [p \in Parents |-> "none"]
  /\ replyCache = [p \in Parents |-> "none"]
  /\ phase = [p \in Parents |-> "idle"]
  /\ badSuperseded = FALSE
  /\ badCachedRetry = FALSE

StartSweep2 ==
  /\ ~sweep2Started
  /\ sweep2Started' = TRUE
  /\ followup' = [followup EXCEPT ![1] = "none"]
  /\ UNCHANGED <<everSettled, ticketIssued, lease, dispatch, replyCache, phase, badSuperseded, badCachedRetry>>

StartParent(p) ==
  LET s == SweepOf(p) IN
  /\ (s = 1 \/ sweep2Started)
  /\ phase[p] = "idle"
  /\ ~lease[p]
  /\ lease' = [lease EXCEPT ![p] = TRUE]
  /\ dispatch' = [dispatch EXCEPT ![p] = "claimed"]
  /\ followup' =
       IF dispatch[p] /= "claimed" /\ ~NewerSweep(s) /\ followup[s] = "none"
       THEN [followup EXCEPT ![s] = "unsettled"]
       ELSE followup
  /\ phase' = [phase EXCEPT ![p] = "claimed"]
  /\ UNCHANGED <<sweep2Started, everSettled, ticketIssued, replyCache, badSuperseded, badCachedRetry>>

CompleteParentOk(p) ==
  LET s == SweepOf(p)
      drop == IF CheckNewerSweepInUnsettled
              THEN (followup[s] = "settled" \/ NewerSweep(s))
              ELSE followup[s] = "settled"
      withC == ~drop
  IN
  /\ phase[p] = "claimed"
  /\ replyCache' = [replyCache EXCEPT ![p] = IF withC THEN "withC" ELSE "withoutC"]
  /\ phase' = [phase EXCEPT ![p] = "done"]
  /\ ticketIssued' = IF withC THEN [ticketIssued EXCEPT ![s] = TRUE] ELSE ticketIssued
  /\ badSuperseded' = (badSuperseded \/ (withC /\ everSettled[s]))
  /\ UNCHANGED <<sweep2Started, followup, everSettled, lease, dispatch, badCachedRetry>>

CompleteParentR2Fail(p) ==
  /\ phase[p] = "claimed"
  /\ dispatch' = [dispatch EXCEPT ![p] = "staged"]
  /\ lease' = [lease EXCEPT ![p] = FALSE]
  /\ phase' = [phase EXCEPT ![p] = "idle"]
  /\ UNCHANGED <<sweep2Started, followup, everSettled, ticketIssued, replyCache, badSuperseded, badCachedRetry>>

RetryCachedParent(p) ==
  LET s == SweepOf(p)
      drop == IF FilterCachedReply
              THEN (followup[s] = "settled" \/ (CheckNewerSweepInUnsettled /\ NewerSweep(s)))
              ELSE FALSE
      withC == replyCache[p] = "withC" /\ ~drop
  IN
  /\ phase[p] = "done"
  /\ lease[p]
  /\ replyCache[p] /= "none"
  /\ ticketIssued' = IF withC THEN [ticketIssued EXCEPT ![s] = TRUE] ELSE ticketIssued
  /\ badCachedRetry' = (badCachedRetry \/ (withC /\ everSettled[s]))
  /\ UNCHANGED <<sweep2Started, followup, everSettled, lease, dispatch, replyCache, phase, badSuperseded>>

SettleChild(s) ==
  /\ ticketIssued[s]
  /\ ~everSettled[s]
  /\ everSettled' = [everSettled EXCEPT ![s] = TRUE]
  /\ followup' = IF followup[s] = "unsettled" THEN [followup EXCEPT ![s] = "settled"] ELSE followup
  /\ UNCHANGED <<sweep2Started, ticketIssued, lease, dispatch, replyCache, phase, badSuperseded, badCachedRetry>>

Done ==
  /\ everSettled[1]
  /\ everSettled[2]
  /\ \A p \in Parents : phase[p] = "done"
  /\ UNCHANGED vars

Next ==
  \/ StartSweep2
  \/ \E p \in Parents : StartParent(p)
  \/ \E p \in Parents : CompleteParentOk(p)
  \/ \E p \in Parents : CompleteParentR2Fail(p)
  \/ \E p \in Parents : RetryCachedParent(p)
  \/ \E s \in 1..2 : SettleChild(s)
  \/ Done

NoReissueAfterSuperseded == ~badSuperseded
NoReissueOnCachedRetry == ~badCachedRetry

====
