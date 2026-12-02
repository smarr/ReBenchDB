-- A specific software version, possibly used by multiple environments
-- or versions of environments.
CREATE TABLE SoftwareVersionInfo (
  id serial primary key,
  name varchar,
  version varchar,
  unique (name, version)
);

-- Identifies the specific state of an environment, including
-- the relevant software versions.
CREATE TABLE Environment (
  id serial primary key,
  hostname varchar unique,
  osType varchar,
  -- total number of bytes of memory provided by the system
  memory bigint,
  cpu varchar,

  -- nominal clock speed in Hz
  clockSpeed bigint,
  note text
);

-- A specific criterion that is measured for a benchmark.
-- This can be anything, from total time over memory consumption
-- to other things or parts worth measuring.
CREATE TABLE Criterion (
  id serial primary key,
  name varchar,
  unit varchar,

  unique (name, unit)
);

-- Groups all the data that belongs together.
-- ReBenchDB is meant to keep data for multiple experiments.
CREATE TABLE Project (
  id serial primary key,
  name varchar,
  slug varchar,
  description text,
  logo varchar,
  showChanges bool DEFAULT true,
  allResults bool DEFAULT false,
  githubNotification bool DEFAULT true,

  -- display projects in descending order of position
  position integer DEFAULT 0,

  -- the bases for comparisons that we generate when a experiment is completed
  baseBranch varchar,

  namespaceId int NOT NULL,

  -- Projects require an API key to be set in order to submit data
  -- Except if they were created before the migration
  requiresApiKey bool NOT NULL DEFAULT true,
  apiKey varchar unique CHECK (apiKey ~ '^rdbp_[0-9a-f]{64}$'),

  unique (namespaceId, name)
);

CREATE UNIQUE INDEX project_namespaceid_lower_slug_key
  ON Project (namespaceId, lower(slug));

-- Identifies the specific state of the source, the code, on which
-- an experiment and its measurements are based.
CREATE TABLE Source (
  id serial primary key,
  repoURL varchar,
  branchOrTag varchar,
  commitId varchar unique,
  commitMessage text,
  authorName varchar,
  authorEmail varchar,
  committerName varchar,
  committerEmail varchar
);

-- ReBench executes experiments to collect the desired measurements.
-- An experiment can be composed of multiple Trials.
-- To identify experiments, we use a name.
-- Optionally, a more elaborated description can be provided for documentation.
CREATE TABLE Experiment (
  id serial primary key,

  name varchar NOT NULL,
  projectId smallint,

  description text,

  unique (projectId, name),

  foreign key (projectId) references Project (id)
);

-- Is part of an experiment, and consists of measurements.
-- Multiple trials can belong to a single experiment.
-- Trials are something like CI jobs or manual executions to collect
-- all the data for a specific experiment.
CREATE TABLE Trial (
  id serial primary key,
  manualRun bool,
  startTime timestamp with time zone,

  expId smallint,

  username varchar,
  envId smallint,
  sourceId smallint,

  -- details on system settings that influence noise level for measurements
  denoise jsonb,

  -- can only be supplied when everything is done
  -- but we may want to start storing data before
  endTime timestamp with time zone NULL,

  -- We assume that there is only
  -- a single trial per user/environment/startTime/experiment.
  -- sourceId is not included, since it should be
  -- functionally dependent on startTime in the intended scenarios.
  unique (username, envId, expId, startTime),

  foreign key (expId) references Experiment (id),
  foreign key (envId) references Environment (id),
  foreign key (sourceId) references Source (id)
);

-- Documents the software versions used by a specific environment.
CREATE TABLE SoftwareUse (
  envId smallint,
  softId smallint,
  primary key (envId, softId),

  foreign key (envId) references Environment (id),
  foreign key (softId) references SoftwareVersionInfo (id)
);

-- A concrete execution of a benchmark by a specific executor.
-- A run is a specific combination of variables.
-- It can be executed multiple times.
-- Each time is referred to as an invocation.
-- One run itself can also execute a benchmark multiple times,
-- which we refer to as iterations of a run.
CREATE TABLE Run (
  id serial primary key,
  benchmark varchar NOT NULL,
  suite varchar NOT NULL,
  executor varchar NOT NULL,
  cmdline text unique NOT NULL,
  location text,
  varValue varchar,
  cores varchar,
  inputSize varchar,
  extraArgs varchar,
  maxInvocationTime int NOT NULL,
  minIterationTime int NOT NULL,
  warmup int
);

-- One value for one specific criterion.
CREATE TABLE Measurement (
  runId int,
  trialId int,
  criterion smallint,
  invocation smallint,

  values float4[] NOT NULL,

  primary key (runId, trialId, criterion, invocation),
  foreign key (trialId) references Trial (id),
  foreign key (runId) references Run (id),
  foreign key (criterion) references Criterion (id)
);

CREATE TABLE ProfileData (
  runId int,
  trialId int,
  invocation smallint,
  numIterations smallint,

  value text NOT NULL,

  primary key (runId, trialId, numIterations, invocation),
  foreign key (trialId) references Trial (id),
  foreign key (runId) references Run (id)
);

-- Summary Statistics for comparing over time
CREATE TABLE Timeline (
  runId int,
  trialId int,
  criterion smallint,

  numSamples int,

  minVal float4,
  maxVal float4,
  sdVal  float4,
  mean   float4,
  median float4,

  -- bootstrap confidence interval 95%-tile
  bci95low float4,
  bci95up  float4,

  primary key (runId, trialId, criterion),
  foreign key (trialId) references Trial (id),
  foreign key (runId) references Run (id),
  foreign key (criterion) references Criterion (id)
);

-- A Namespace is either a user account or user group, and ensures that
-- there are no name collisions between users and groups.
CREATE TABLE Namespace (
  id serial primary key,
  name varchar NOT NULL CHECK (name ~ '^[0-9a-zA-Z-]+$'), -- has to be a valid `slug`
  type char(1) NOT NULL CHECK (type IN ('u', 'g')),
  apiKey varchar unique CHECK (apiKey ~ '^rdbn_[0-9a-f]{64}$'),

  -- lets UserAccount and UserGroup reference the id together with the type
  unique (id, type)
);

CREATE UNIQUE INDEX namespace_lower_name_key ON Namespace (lower(name));

-- User Accounts
CREATE TABLE UserAccount (
  id int primary key,
  type char(1) NOT NULL DEFAULT 'u' CHECK (type = 'u'),
  email varchar unique,
  passwordHash varchar,
  createdAt timestamp with time zone DEFAULT now(),
  isActive bool NOT NULL DEFAULT true, -- deactivated users cannot log in

  foreign key (id, type) references Namespace (id, type)
);

CREATE TABLE UserGroup (
  id int primary key,
  type char(1) NOT NULL DEFAULT 'g' CHECK (type = 'g'),
  description text,
  createdAt timestamp with time zone DEFAULT now(),
  createdBy int REFERENCES UserAccount (id),

  foreign key (id, type) references Namespace (id, type)
);

CREATE TYPE groupRole AS ENUM ('member', 'admin');

CREATE TABLE GroupMembership (
  groupId int REFERENCES UserGroup (id),
  accountId int REFERENCES UserAccount (id),
  role groupRole NOT NULL,
  primary key (groupId, accountId)
);

ALTER TABLE Project
  ADD FOREIGN KEY (namespaceId) REFERENCES Namespace (id);

CREATE TYPE projectRole AS ENUM ('view', 'edit', 'owner');

CREATE TABLE ProjectPermissions (
  projectId int REFERENCES Project (id),
  namespaceId int REFERENCES Namespace (id),
  role projectRole NOT NULL,
  PRIMARY KEY (projectId, namespaceId)
);

-- The admin account owns the legacy group
INSERT INTO Namespace (name, type) VALUES ('admin', 'u');
INSERT INTO UserAccount (id)
  SELECT id FROM Namespace WHERE name = 'admin';

INSERT INTO Namespace (name, type) VALUES ('legacy', 'g');
INSERT INTO UserGroup (id, description, createdBy)
  SELECT legacy.id, 'Projects created before users and groups existed',
         admin.id
    FROM Namespace legacy, Namespace admin
   WHERE legacy.name = 'legacy' AND admin.name = 'admin';
INSERT INTO GroupMembership (groupId, accountId, role)
  SELECT g.id, g.createdBy, 'admin'
    FROM UserGroup g
    JOIN Namespace n ON n.id = g.id
   WHERE n.name = 'legacy';

-- Used by ReBenchDB's perf-tracker, for self-performance tracking
CREATE PROCEDURE recordAdditionalMeasurement(
  aRunId int,
  aTrialId int,
  aCriterionId smallint,
  aValue float4)
LANGUAGE plpgsql
AS $$
  BEGIN
    UPDATE Measurement m
      SET values = array_append(values, aValue)
      WHERE
        m.runId = aRunId AND
        m.trialId = aTrialId AND
        m.criterion = aCriterionId AND
        m.invocation = 1;

    IF NOT FOUND THEN
      INSERT INTO Measurement (runId, trialId, criterion, invocation, values)
      VALUES (aRunId, aTrialId, aCriterionId, 1, ARRAY[aValue]);
    END IF;
  END;
$$;
