import {listStockConversions,listStockConversionFormulas,getConversionOptions} from "@/lib/actions/stock-conversions";
import {StockConversionManager} from "@/components/modules/StockConversionManager";
export async function StockConversionHistory(){const [rows,formulas,options]=await Promise.all([listStockConversions(),listStockConversionFormulas(),getConversionOptions()]);return <StockConversionManager rows={rows} formulas={formulas} options={options}/>;}
