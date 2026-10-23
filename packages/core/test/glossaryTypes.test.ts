import { describe, expect, it } from "vitest";
import { compareDataType, describeType, normalizeDomainType, parseDataType } from "../src/domain/glossaryTypes";

describe("parseDataType", () => {
  const cases: [raw: string, family: string, length?: number, scale?: number][] = [
    ["VARCHAR2(20)", "varchar", 20],
    ["VARCHAR2(20 BYTE)", "varchar", 20],
    ["varchar2(20 char)", "varchar", 20],
    ["character varying(100)", "varchar", 100],
    ["character varying", "varchar"],
    ["NVARCHAR2(50)", "varchar", 50],
    ["nvarchar(50)", "varchar", 50],
    ["varchar(255)", "varchar", 255],
    ["char(1)", "char", 1],
    ["CHAR(10 BYTE)", "char", 10],
    ["bpchar", "char"],
    ["character(3)", "char", 3],
    ["NCHAR(2)", "char", 2],
    ["text", "text"],
    ["CLOB", "text"],
    ["longtext", "text"],
    ["int(11)", "integer", 11],
    ["int(11) unsigned", "integer", 11],
    ["integer", "integer"],
    ["bigint", "integer"],
    ["smallint", "integer"],
    ["tinyint(1)", "integer", 1],
    ["NUMBER(10,0)", "numeric", 10, 0],
    ["NUMBER(10)", "numeric", 10, 0],
    ["NUMBER", "numeric"],
    ["numeric(12,3)", "numeric", 12, 3],
    ["decimal(10,2)", "numeric", 10, 2],
    ["numeric", "numeric"],
    ["double precision", "float"],
    ["FLOAT", "float"],
    ["BINARY_DOUBLE", "float"],
    ["date", "date"],
    ["DATE", "date"],
    ["datetime", "timestamp"],
    ["datetime(6)", "timestamp"],
    ["TIMESTAMP(6)", "timestamp"],
    ["timestamp without time zone", "timestamp"],
    ["timestamp with time zone", "timestamp"],
    ["TIMESTAMP(6) WITH TIME ZONE", "timestamp"],
    ["time", "time"],
    ["boolean", "boolean"],
    ["bytea", "binary"],
    ["BLOB", "binary"],
    ["jsonb", "json"],
    ["uuid", "uuid"],
  ];
  it.each(cases)("%s", (raw, family, length, scale) => {
    const parsed = parseDataType(raw);
    expect(parsed.family).toBe(family);
    expect(parsed.length).toBe(length);
    expect(parsed.scale).toBe(scale);
  });

  it("keeps an unknown type as its lower-case name and ignores enum value lists", () => {
    expect(parseDataType("GEOMETRY").family).toBe("geometry");
    expect(parseDataType("enum('a','b')").family).toBe("enum");
    expect(parseDataType("enum('a','b')").length).toBeUndefined();
  });
});

describe("describeType", () => {
  it("prints family, length and scale", () => {
    expect(describeType({ family: "varchar", length: 20 })).toBe("varchar(20)");
    expect(describeType({ family: "numeric", length: 15, scale: 2 })).toBe("numeric(15,2)");
    expect(describeType({ family: "numeric", length: 15, scale: 0 })).toBe("numeric(15,0)");
    expect(describeType({ family: "date" })).toBe("date");
    expect(describeType({ family: "varchar" })).toBe("varchar");
  });
});

describe("normalizeDomainType", () => {
  it("maps vendor names to the family and keeps length and scale", () => {
    expect(normalizeDomainType({ dataType: "VARCHAR2", length: 20 })).toEqual({ dataType: "varchar", length: 20 });
    expect(normalizeDomainType({ dataType: "number", length: 15, scale: 2 })).toEqual({ dataType: "numeric", length: 15, scale: 2 });
    expect(normalizeDomainType({ dataType: "DATE" })).toEqual({ dataType: "date" });
  });
  it("reads length from the type text when the length is not given, and explicit values win", () => {
    expect(normalizeDomainType({ dataType: "varchar(30)" })).toEqual({ dataType: "varchar", length: 30 });
    expect(normalizeDomainType({ dataType: "varchar(30)", length: 40 })).toEqual({ dataType: "varchar", length: 40 });
    expect(normalizeDomainType({ dataType: "numeric(10,2)" })).toEqual({ dataType: "numeric", length: 10, scale: 2 });
  });
  it("rejects an empty type, a negative or fractional length and a scale above the length", () => {
    expect(() => normalizeDomainType({ dataType: " " })).toThrow(/dataType/);
    expect(() => normalizeDomainType({ dataType: "varchar", length: -1 })).toThrow(/length/);
    expect(() => normalizeDomainType({ dataType: "varchar", length: 1.5 })).toThrow(/length/);
    expect(() => normalizeDomainType({ dataType: "numeric", length: 5, scale: 6 })).toThrow(/scale/);
  });
});

describe("compareDataType", () => {
  const domain = (dataType: string, length?: number, scale?: number) => ({ dataType, ...(length === undefined ? {} : { length }), ...(scale === undefined ? {} : { scale }) });
  it("compares varchar length when both sides have one", () => {
    expect(compareDataType(parseDataType("VARCHAR2(20)"), domain("varchar", 20))).toEqual({ match: true, lengthCompared: true });
    expect(compareDataType(parseDataType("varchar(10)"), domain("varchar", 20))).toEqual({ match: false, lengthCompared: true });
  });
  it("compares only the family when the collected type has no length (PostgreSQL)", () => {
    expect(compareDataType(parseDataType("character varying"), domain("varchar", 20))).toEqual({ match: true, lengthCompared: false });
    expect(compareDataType(parseDataType("integer"), domain("varchar", 20))).toEqual({ match: false, lengthCompared: false });
  });
  it("tells char from varchar and date from timestamp", () => {
    expect(compareDataType(parseDataType("char(20)"), domain("varchar", 20)).match).toBe(false);
    expect(compareDataType(parseDataType("timestamp(6)"), domain("date")).match).toBe(false);
    expect(compareDataType(parseDataType("DATE"), domain("date")).match).toBe(true);
    expect(compareDataType(parseDataType("datetime"), domain("timestamp")).match).toBe(true);
  });
  it("ignores the display width of integers", () => {
    expect(compareDataType(parseDataType("int(11)"), domain("integer")).match).toBe(true);
    expect(compareDataType(parseDataType("bigint(20)"), domain("integer", 10)).match).toBe(true);
  });
  it("treats numbers without a fractional part as integers and compares precision and scale of numerics", () => {
    expect(compareDataType(parseDataType("NUMBER(10,0)"), domain("integer")).match).toBe(true);
    expect(compareDataType(parseDataType("int"), domain("numeric", 15, 0)).match).toBe(true);
    expect(compareDataType(parseDataType("NUMBER(15,2)"), domain("integer")).match).toBe(false);
    expect(compareDataType(parseDataType("NUMBER(15,0)"), domain("numeric", 15, 0)).match).toBe(true);
    expect(compareDataType(parseDataType("NUMBER(15,2)"), domain("numeric", 15, 0)).match).toBe(false);
    expect(compareDataType(parseDataType("decimal(10,2)"), domain("numeric", 10, 2)).match).toBe(true);
    expect(compareDataType(parseDataType("decimal(12,2)"), domain("numeric", 10, 2)).match).toBe(false);
  });
});
